import { union, uniq } from 'lodash-es';
import config from 'config';
import pgFormat from 'pg-format';

import { parseQuery, queryComplexity } from '../search/parser';
import {
  IN_POSTS,
  IN_COMMENTS,
  Condition,
  IN_ALL,
  ScopeStart,
  InScope,
  SeqTexts,
  IN_ACCOUNTS,
  toPrefixQuery,
  IN_CONTENT,
} from '../search/query-tokens';
import { List } from '../open-lists';
import { Comment } from '../../models';

import { sqlIn, sqlIntarrayIn, andJoin, orJoin, sqlNot } from './utils';

/**
 * @typedef {import('../search/query-tokens').Token} Token
 * @typedef {import('../types').UUID} UUID
 */

// Conditions whose arguments are account usernames
const conditionsWithAccNames = [
  'in',
  'commented-by',
  'liked-by',
  'cliked-by',
  'from',
  'author',
  'to',
];

///////////////////////////////////////////////////
// Search
///////////////////////////////////////////////////

const searchTrait = (superClass) =>
  class extends superClass {
    /**
     * Parses and validates a search query, so that several search methods can
     * share the parsed tokens and the DB lookups they need. The lookups are lazy
     * and performed at most once. The context is bound to `viewerId`, so it must
     * only be passed to the methods called with the same viewer.
     *
     * @param {string} query
     * @param {Object} options
     * @param {UUID|null} options.viewerId
     * @param {number} options.maxQueryComplexity
     * @returns {import('./index').SearchContext}
     */
    prepareSearchContext(
      query,
      { viewerId = null, maxQueryComplexity = config.search.maxQueryComplexity } = {},
    ) {
      const parsedQuery = parseQuery(query);

      if (queryComplexity(parsedQuery) > maxQueryComplexity) {
        throw invalidQueryError(`The search query is too complex, try to simplify it`);
      }

      let accountsMap = null;
      let notBannedSQLFabric = null;

      return {
        parsedQuery,
        // Note that this call also replaces 'me' with the viewer's username in parsedQuery
        getAccountsMap: () => (accountsMap ??= this._getAccountsUsedInQuery(parsedQuery, viewerId)),
        getNotBannedSQLFabric: () =>
          (notBannedSQLFabric ??= this.notBannedActionsSQLFabric(viewerId)),
      };
    }

    async search(
      query,
      {
        viewerId = null,
        limit = 30,
        offset = 0,
        sort = 'bumped',
        maxQueryComplexity,
        searchContext,
      } = {},
    ) {
      const { parsedQuery, getAccountsMap, getNotBannedSQLFabric } =
        searchContext ?? this.prepareSearchContext(query, { viewerId, maxQueryComplexity });

      assertViewerForAuthConditions(parsedQuery, viewerId);

      let hasContentTokens = false;
      let hasAccountTokens = false;
      walkWithScope(parsedQuery, (token, currentScope) => {
        hasContentTokens ||= token instanceof Condition || Boolean(currentScope & IN_CONTENT);
        hasAccountTokens ||= Boolean(currentScope & IN_ACCOUNTS);
      });

      if (
        !hasContentTokens &&
        (hasAccountTokens ||
          parsedQuery.some((t) => t instanceof ScopeStart && t.scope === IN_ACCOUNTS))
      ) {
        return [];
      }

      // Map from username to User/Group object (or null)
      const accountsMap = await getAccountsMap();

      const allContent = (scope) => (scope & IN_CONTENT) === IN_CONTENT;
      const postsOnly = (scope) => (scope & IN_CONTENT) === IN_POSTS;
      const commentsOnly = (scope) => (scope & IN_CONTENT) === IN_COMMENTS;

      // Text queries
      // Search for this text in posts and comments
      const commonTextQuery = getTSQuery(parsedQuery, allContent);
      // Search for this text only in posts
      const postsOnlyTextQuery = getTSQuery(parsedQuery, postsOnly);
      // Search for this text only in comments
      const commentsOnlyTextQuery = getTSQuery(parsedQuery, commentsOnly);

      // Text authorship (the 'author:'/'by:' filter)
      const commonTextAuthors = namesToIds(getAuthorNames(parsedQuery, allContent), accountsMap);
      const postTextAuthors = namesToIds(getAuthorNames(parsedQuery, postsOnly), accountsMap);
      const commentTextAuthors = namesToIds(getAuthorNames(parsedQuery, commentsOnly), accountsMap);

      // Post author filter (the 'from:' filter)
      const postAuthors = namesToIds(getPostAuthorNames(parsedQuery), accountsMap);

      // Date
      const commonPostsDateSQL = contentDateSQL(parsedQuery, 'p.created_at', allContent);
      const commonCommentsDateSQL = contentDateSQL(parsedQuery, 'c.created_at', allContent);
      const postsOnlyDateSQL = contentDateSQL(parsedQuery, 'p.created_at', postsOnly);
      const commentsOnlyDateSQL = contentDateSQL(parsedQuery, 'c.created_at', commentsOnly);

      const postsDateSQL = postDateFilterSQL(parsedQuery, 'p.created_at');

      // Attached content
      const [positiveHasTypes, negativeHasTypes] = getHasTypes(parsedQuery);
      const hasTypes = [...(positiveHasTypes || []), ...(negativeHasTypes || [])];
      const hasTypesSQL = hasTypesFiltersSQL(positiveHasTypes, negativeHasTypes, 'att', 'ar');
      const useFilesTable = hasTypes.some((type) => type !== 'article');
      const useArticlesTable = hasTypes.includes('article') || Boolean(commonTextQuery);

      // Posts privacy flags
      const postsPrivacySQL = privacyFiltersSQL(parsedQuery, 'p');

      // Counters
      const postCountersSQL = andJoin([
        countersFiltersSQL(parsedQuery, 'comments', 'pc.comments_count'),
        countersFiltersSQL(parsedQuery, 'likes', 'pc.likes_count'),
      ]);
      const usePostCountersTable = isNonTrivialSQL(postCountersSQL);

      const commentCountersSQL = countersFiltersSQL(
        parsedQuery,
        'clikes',
        'cc.likes_count',
        (scope) => scope & IN_COMMENTS,
      );
      const useCommentCountersTable = isNonTrivialSQL(commentCountersSQL);

      // Posts elements

      // Posts feeds
      const postsFeedIdsLists = await this._getFeedIdsLists(parsedQuery, accountsMap);
      const postsFeedsSQL = andJoin(
        postsFeedIdsLists.map(({ list, discussions }) => {
          const feedSQL = sqlIntarrayIn('p.feed_ids', list);

          if (!discussions) {
            return feedSQL;
          }

          return list.inclusive
            ? orJoin([feedSQL, pgFormat('p.user_id=%L', viewerId)])
            : andJoin([feedSQL, pgFormat('p.user_id<>%L', viewerId)]);
        }),
      );

      // Privacy restrictions for posts
      const postsRestrictionsSQL = await this.postsVisibilitySQL(viewerId);

      /**
       * Text, author, and date conditions scoped to all content are evaluated in each UNION
       * branch against that branch's content. Conditions scoped only to posts or comments are
       * shared filters, so every branch enforces them against the corresponding content.
       *
       * When an all-content condition exists, separate UNION branches let PostgreSQL optimize
       * the post body, comment body, and article text matches independently.
       */

      const postsPartSQL = andJoin([
        commonTextQuery && `p.body_tsvector @@ ${commonTextQuery}`,
        commonTextAuthors && sqlIn('p.user_id', commonTextAuthors),
        commonPostsDateSQL,
      ]);

      const commentsPartSQL = andJoin([
        commonTextQuery && `c.body_tsvector @@ ${commonTextQuery}`,
        commonTextAuthors && sqlIn('c.user_id', commonTextAuthors),
        commonCommentsDateSQL,
      ]);

      const articlesPartSQL = andJoin([
        commonTextQuery &&
          orJoin([
            `ar.title_tsvector @@ ${commonTextQuery}`,
            `ar.digest_tsvector @@ ${commonTextQuery}`,
          ]),
        commonTextAuthors && sqlIn('p.user_id', commonTextAuthors),
        commonPostsDateSQL,
      ]);

      // Authors
      const postsOnlyAuthorsSQL = postTextAuthors && sqlIn('p.user_id', postTextAuthors);
      const commentsOnlyAuthorsSQL = commentTextAuthors && sqlIn('c.user_id', commentTextAuthors);

      const postsAuthorsFilterSQL = andJoin([postAuthors && sqlIn('p.user_id', postAuthors)]);

      const hasCommonContentCondition = postsPartSQL !== 'true' || commentsPartSQL !== 'true';

      // Comments elements
      const cLikesSQL = getClikesAuthorsSQL(parsedQuery, 'cl.user_id', accountsMap);
      const useCLikesTable = isNonTrivialSQL(cLikesSQL);
      const useCommentsTable =
        hasCommonContentCondition ||
        Boolean(commentsOnlyTextQuery) ||
        isNonTrivialSQL(commentsOnlyAuthorsSQL) ||
        isNonTrivialSQL(commentsOnlyDateSQL) ||
        useCLikesTable ||
        useCommentCountersTable;

      // Apply comment visibility restrictions in the join so posts with no visible comments remain.
      let commentsRestrictionSQL = 'true';

      if (useCommentsTable) {
        const notBannedSQLFabric = await getNotBannedSQLFabric();
        commentsRestrictionSQL = andJoin([
          'not c.to_delete',
          pgFormat('c.hide_type=%L', Comment.VISIBLE),
          notBannedSQLFabric('c'),
        ]);
      }

      const fromSQL = joinLines([
        `from posts p`,
        `join users u on p.user_id = u.uid`,
        useCommentsTable &&
          `left join comments c on ${andJoin(['c.post_id = p.uid', commentsRestrictionSQL])}`,
        useCLikesTable && `left join comment_likes cl on cl.comment_id = c.id`,
        useFilesTable && `left join attachments att on att.post_id = p.uid`,
        useArticlesTable && `left join articles ar on ar.post_id = p.uid and not ar.to_delete`,
        usePostCountersTable && `join post_counters pc on pc.post_id = p.uid`,
        useCommentCountersTable && `join comment_counters cc on cc.comment_id = c.uid`,
      ]);

      const commonWhereSQL = andJoin([
        postsAuthorsFilterSQL,
        postsDateSQL,
        postsOnlyTextQuery && `p.body_tsvector @@ ${postsOnlyTextQuery}`,
        commentsOnlyTextQuery && `c.body_tsvector @@ ${commentsOnlyTextQuery}`,
        postsOnlyAuthorsSQL,
        commentsOnlyAuthorsSQL,
        postsOnlyDateSQL,
        commentsOnlyDateSQL,
        postsRestrictionsSQL,
        postCountersSQL,
        commentCountersSQL,
        // The comment_likes table is joined via the (LEFT JOINed) comments table, so a post
        // without visible comments would otherwise have the same aggregate as a visible
        // comment without likes
        useCLikesTable && 'c.id is not null',
        postsPrivacySQL,
      ]);

      const [postsPartQuery, commentsPartQuery, articlesPartQuery] = [
        postsPartSQL,
        commentsPartSQL,
        articlesPartSQL,
      ].map((partSQL) =>
        // The selecting query is almost the same for both UNION's members, the
        // difference is only in the partSQL condition
        joinLines([
          `select p.uid, p.${sort}_at as date, p.id`,
          fromSQL,
          `where`,
          andJoin([partSQL, commonWhereSQL]),
          `group by p.uid, p.${sort}_at, p.id`,
          `having ${andJoin([hasTypesSQL, cLikesSQL])}`,
        ]),
      );

      const fullSQL = joinLines([
        // Use CTE here for better performance. PostgreSQL optimizer cannot
        // properly optimize conditions like `where feed_ids && '{111}' and
        // user_id <> '222-222-222'`. It is better to filter `feed_ids &&` first
        // and `user_id <>` later. We force this order using the CTE
        // (postsFeedsSQL is mostly about `feed_ids &&` conditions).
        postsFeedsSQL !== 'true' &&
          `with posts as materialized (select * from posts p where ${postsFeedsSQL})`,

        joinLines(
          hasCommonContentCondition
            ? [postsPartQuery, commentsPartQuery, commonTextQuery && articlesPartQuery]
            : [postsPartQuery],
          'union',
        ),
        `order by date desc, id desc limit ${+limit} offset ${+offset}`,
      ]);

      // console.log(fullSQL);

      return this.database.getCol(fullSQL);
    }

    /**
     * Search in users/groups accounts
     *
     * @param {string} query
     * @param {Object} options
     * @param {UUID|null} options.viewerId
     * @param {number} options.maxQueryComplexity
     * @param {import('./index').SearchContext} [options.searchContext]
     * @returns {Promise<UUID[]>}
     */
    async searchInAccounts(query, { viewerId = null, maxQueryComplexity, searchContext } = {}) {
      const { parsedQuery } =
        searchContext ?? this.prepareSearchContext(query, { viewerId, maxQueryComplexity });

      // Collecting text query parts. This part is for the screennames and
      // descriptions, we treat them as regular texts.
      let textQuery;

      // We processing usernames in a special way, because we need to search
      // _inside_ them. For example, we want to find 'badapple' username by the
      // 'bad', 'apple' or 'bad apple' queries. Effectively, we want to search
      // by substrings of username strings.
      //
      // To achieve this, we index all _suffixes_ of username ('badapple',
      // 'adapple', 'dapple' and so on). Then we performing search by _prefix_
      // query ('bad' -> 'bad*', 'apple' -> 'apple*'). With this approach we can
      // find 'badapple' by 'bad' (matches by prefix to 'badapple' suffix),
      // 'apple' (matches by prefix to 'apple' suffix) or 'bad apple' (matches
      // both).
      let usernameQuery;

      {
        const result = [];
        const usernameResult = [];

        walkWithScope(parsedQuery, (token, scope) => {
          if ((scope & IN_ACCOUNTS) === 0) {
            return;
          }

          if (token instanceof SeqTexts) {
            result.push(token.toTSQuery());
            usernameResult.push(toPrefixQuery(token).toTSQuery());
          }

          if (token instanceof InScope) {
            result.push(token.text.toTSQuery());
            usernameResult.push(toPrefixQuery(token.text).toTSQuery());
          }
        });

        textQuery = result.join(' && ');

        if (result.length > 1) {
          textQuery = `(${textQuery})`;
        }

        usernameQuery = usernameResult.join(' && ');

        if (usernameResult.length > 1) {
          usernameQuery = `(${usernameQuery})`;
        }
      }

      const textSql = orJoin([
        textQuery && `u.screen_name_tsvector @@ ${textQuery}`,
        textQuery && `u.description_tsvector @@ ${textQuery}`,
        usernameQuery && `u.username_tsvector @@ ${usernameQuery}`,
      ]);

      // Viewer can search the following user/group accounts:
      // - Public and protected
      // - Private, viewer subscribed to
      // - Private, subscribed to viewer
      // - Private, the viewer themselves
      const privateAccIds = viewerId
        ? await this.database.getCol(
            joinLines([
              `select distinct u.uid`,
              `from users u`,
              `join feeds f on u.uid = f.user_id and f.name = 'Posts'`,
              `join feeds vf on vf.user_id = :viewerId and vf.name = 'Posts'`,
              `left join subscriptions s on f.uid = s.feed_id and s.user_id = :viewerId`,
              `left join subscriptions vs on vs.feed_id = vf.uid and vs.user_id = u.uid`,
              `where u.is_private`,
              `and (s.user_id is not null or vs.user_id is not null or u.uid = :viewerId)`,
            ]),
            { viewerId },
          )
        : [];

      const accountsRestrictionSQL = orJoin(['not u.is_private', sqlIn('u.uid', privateAccIds)]);

      let accIds = await this.database.getCol(
        joinLines([
          `select u.uid`,
          `from users u`,
          `where`,
          andJoin([textSql, accountsRestrictionSQL]),
        ]),
      );

      // Sort accounts by number of subscribers (descending)
      if (accIds.length > 0) {
        accIds = await this.database.getCol(
          joinLines([
            `select u.uid`,
            `from users u`,
            `left join feeds f on u.uid = f.user_id and f.name = 'Posts'`,
            `left join subscriptions s on f.uid = s.feed_id`,
            `where`,
            sqlIn('u.uid', accIds),
            `group by u.uid`,
            `order by count(s.feed_id) desc`,
          ]),
        );
      }

      return accIds;
    }

    async _getAccountsUsedInQuery(parsedQuery, viewerId) {
      // Map from username to User/Group object (or null)
      const accounts = { me: viewerId && (await this.getFeedOwnerById(viewerId)) };

      let accountNames = [];

      for (const token of parsedQuery) {
        if (token instanceof Condition && conditionsWithAccNames.includes(token.condition)) {
          if (!viewerId && token.args.includes('me')) {
            throw invalidQueryError(`Please sign in to use 'me' as username`);
          }

          token.args = token.args.map((n) => (n === 'me' ? accounts.me.username : n));
          accountNames.push(...token.args);
        }
      }

      accountNames = uniq(accountNames);

      const accountObjects = await this.getFeedOwnersByUsernames(accountNames);

      for (const ao of accountObjects) {
        accounts[ao.username] = ao;
      }

      for (const name of accountNames) {
        if (!accounts[name]) {
          accounts[name] = null;
        }
      }

      return accounts;
    }

    /**
     * A post can belong to multiple feeds, so this function returns an array of Lists of feed intIds.
     * Post can belongs to many feeds, so this function returns an array of Lists of feed intId's.
     *
     * @param {Token[]} tokens
     * @param {Object} accountsMap
     * @returns {Promise<{list: List<number>, discussions: boolean}[]>}
     */
    async _getFeedIdsLists(tokens, accountsMap) {
      const condToFeedNames = {
        in: 'Posts',
        'commented-by': 'Comments',
        'liked-by': 'Likes',
      };
      // For gone users only the Comments feed is available (comments aren't deleted when user gone).
      const goneUsersFeeds = ['Comments'];
      const myFeedNames = ['saves', 'directs', 'discussions', 'friends'];

      return await Promise.all(
        tokens
          .filter(
            (t) =>
              t instanceof Condition &&
              (!!condToFeedNames[t.condition] || t.condition === 'in-my' || t.condition === 'to'),
          )
          .map(async (t) => {
            const feedName = condToFeedNames[t.condition];

            // in:, commented-by:, liked-by:
            if (feedName) {
              const userIds = uniq(t.args)
                .map((n) => accountsMap[n])
                .filter((u) => u && (u.isActive || goneUsersFeeds.includes(feedName)))
                .map((u) => u.id);

              const feedIntIds = await this.getUsersNamedFeedsIntIds(userIds, [feedName]);
              return { list: new List(feedIntIds, !t.exclude), discussions: false };
            }

            if (t.condition === 'to') {
              const userIds = uniq(t.args)
                .map((n) => accountsMap[n])
                .filter((u) => u?.isUser())
                .map((u) => u.id);

              const groupIds = uniq(t.args)
                .map((n) => accountsMap[n])
                .filter((u) => u?.isActive && u.isGroup())
                .map((u) => u.id);

              const feedIntIds = (
                await Promise.all([
                  this.getUsersNamedFeedsIntIds(userIds, ['Directs']),
                  this.getUsersNamedFeedsIntIds(groupIds, ['Posts']),
                ])
              ).flat();
              return { list: new List(feedIntIds, !t.exclude), discussions: false };
            }

            // in-my:
            const currentUser = accountsMap['me'];
            const names = uniq(t.args).map((n) => (/s$/i.test(n) ? n : `${n}s`));
            const discussions = names.includes('discussions');
            const feedIntIds = await Promise.all(
              names
                .filter((n) => myFeedNames.includes(n))
                .map(async (name) => {
                  switch (name) {
                    case 'saves': {
                      return [await currentUser.getGenericTimelineIntId('Saves')];
                    }
                    case 'directs': {
                      return [await currentUser.getGenericTimelineIntId('Directs')];
                    }
                    case 'discussions': {
                      return await Promise.all([
                        currentUser.getCommentsTimelineIntId(),
                        currentUser.getLikesTimelineIntId(),
                      ]);
                    }
                    case 'friends': {
                      const homeFeed = await currentUser.getRiverOfNewsTimeline();
                      const { destinations } = await this.getSubscriprionsIntIds(homeFeed);
                      return destinations;
                    }
                  }

                  return [];
                }),
            );
            return { list: new List(feedIntIds, !t.exclude), discussions };
          }),
      );
    }
  };

export default searchTrait;

/** An error caused by the user's search query, not by a server failure */
function invalidQueryError(message) {
  return Object.assign(new Error(message), { code: 'INVALID_SEARCH_QUERY' });
}

function walkWithScope(tokens, action) {
  let currentScope = IN_ALL;

  for (const token of tokens) {
    if (token instanceof ScopeStart) {
      currentScope = token.scope;
      continue;
    }

    // Any condition restricts the scope to IN_CONTENT (i.e., excludes IN_ACCOUNTS)
    if (token instanceof Condition) {
      currentScope = currentScope & IN_CONTENT;
    }

    action(token, token instanceof InScope ? token.scope : currentScope);
  }
}

export function walkInScope(tokens, scopeFilter, action) {
  walkWithScope(tokens, (token, currentScope) => scopeFilter(currentScope) && action(token));
}

export function isCondition(token, condition) {
  return token instanceof Condition && token.condition === condition;
}

/**
 * The 'in-my:' filter and the 'me' username refer to the signed in viewer, so
 * they require a viewer. They do not affect the account search.
 */
export function assertViewerForAuthConditions(parsedQuery, viewerId) {
  if (viewerId) {
    return;
  }

  if (parsedQuery.some((t) => isCondition(t, 'in-my'))) {
    throw invalidQueryError(`Please sign in to use 'in-my:' filter`);
  }

  if (
    parsedQuery.some(
      (t) =>
        t instanceof Condition &&
        conditionsWithAccNames.includes(t.condition) &&
        t.args.includes('me'),
    )
  ) {
    throw invalidQueryError(`Please sign in to use 'me' as username`);
  }
}

export function getTSQuery(tokens, scopeFilter) {
  const result = [];

  walkInScope(tokens, scopeFilter, (token) => {
    if (token instanceof SeqTexts) {
      result.push(token.toTSQuery());
    }

    if (token instanceof InScope) {
      result.push(token.text.toTSQuery());
    }
  });

  return result.length > 1 ? `(${result.join(' && ')})` : result.join(' && ');
}

export function getAuthorNames(tokens, scopeFilter) {
  let result = List.everything();

  walkInScope(tokens, scopeFilter, (token) => {
    if (isCondition(token, 'author')) {
      result = List.intersection(result, token.exclude ? List.inverse(token.args) : token.args);
    }
  });

  return result;
}

function getPostAuthorNames(tokens) {
  let result = List.everything();

  for (const token of tokens) {
    if (isCondition(token, 'from')) {
      result = List.intersection(result, token.exclude ? List.inverse(token.args) : token.args);
    }
  }

  return result;
}

function getClikesAuthorsSQL(tokens, field, accountsMap) {
  let positive = null;
  let negative = null;

  walkInScope(
    tokens,
    (scope) => scope & IN_COMMENTS,
    (token) => {
      if (isCondition(token, 'cliked-by')) {
        if (!token.exclude) {
          positive = positive ? union(positive, token.args) : uniq(token.args);
        } else {
          negative = negative ? union(negative, token.args) : uniq(token.args);
        }
      }
    },
  );

  if (positive) {
    positive = positive.map((n) => accountsMap[n]?.intId).filter(Boolean);
  }

  if (negative) {
    negative = negative.map((n) => accountsMap[n]?.intId).filter(Boolean);
  }

  const positiveAgg =
    positive && `coalesce(bool_or(${orJoin(positive.map((id) => `${field} = ${id}`))}), false)`;
  const negativeAgg =
    negative && `coalesce(bool_or(${orJoin(negative.map((id) => `${field} = ${id}`))}), false)`;
  return andJoin([positiveAgg && positiveAgg, negativeAgg && sqlNot(negativeAgg)]);
}

function postDateFilterSQL(tokens, field) {
  const result = [];

  for (const token of tokens) {
    if (isCondition(token, 'post-date')) {
      result.push(intervalSQL(token, field));
    }
  }

  return andJoin(result);
}

export function contentDateSQL(tokens, field, scopeFilter) {
  const result = [];
  walkWithScope(tokens, (token, currentScope) => {
    if (isCondition(token, 'date') && scopeFilter(currentScope)) {
      result.push(intervalSQL(token, field));
    }
  });
  return andJoin(result);
}

function privacyFiltersSQL(tokens, postsTable) {
  const privacyWords = ['public', 'private', 'protected'];
  let positive = null;
  let negative = null;

  for (const token of tokens) {
    if (!isCondition(token, 'is')) {
      continue;
    }

    const words = token.args.filter((w) => privacyWords.includes(w));

    if (!token.exclude) {
      positive = positive ? union(positive, words) : uniq(words);
    } else {
      negative = negative ? union(negative, words) : uniq(words);
    }
  }

  return andJoin([
    positive && orJoin(positive.map((p) => privacySQLCondition(p, postsTable))),
    negative && sqlNot(orJoin(negative.map((p) => privacySQLCondition(p, postsTable)))),
  ]);
}

/**
 * @param {'public' | 'private' | 'protected'} privacyWord
 * @param {string} postsTable
 * @returns {string}
 */
function privacySQLCondition(privacyWord, postsTable) {
  if (privacyWord === 'public') {
    return `not ${postsTable}.is_protected`;
  } else if (privacyWord === 'protected') {
    return `${postsTable}.is_protected and not ${postsTable}.is_private`;
  }

  return `${postsTable}.is_private`;
}

export function countersFiltersSQL(tokens, condition, field, scopeFilter = () => true) {
  const result = [];
  walkInScope(tokens, scopeFilter, (token) => {
    if (isCondition(token, condition)) {
      result.push(intervalSQL(token, field));
    }
  });

  return andJoin(result);
}

function intervalSQL(token, field) {
  const [start, end] = token.args;

  if (start && end) {
    return pgFormat(`${field} %s between %L and %L`, token.exclude ? 'not' : '', start, end);
  } else if (start) {
    return pgFormat(`${field} %s %L`, token.exclude ? '<' : '>=', start);
  } else if (end) {
    return pgFormat(`${field} %s %L`, token.exclude ? '>' : '<=', end);
  }

  return 'false';
}

const commonFileTypes = ['audio', 'image', 'video', 'general'];
/**
 * Returns aggregated List of content types used in 'has:' conditions. Returns null
 * if none of such conditions present.
 *
 * @param {Token[]} tokens
 * @returns {[string[]|null, string[]|null]}
 */
function getHasTypes(tokens) {
  /** @type {string[]|null}  */
  let positive = null;
  /** @type {string[]|null}  */
  let negative = null;

  for (const token of tokens) {
    if (!isCondition(token, 'has')) {
      continue;
    }

    // Select only the valid content types
    const argTypes = token.args
      // The 'file' type means 'audio, image, or general'
      .flatMap((a) => (a === 'file' ? commonFileTypes : a))
      .filter((a) => a === 'article' || commonFileTypes.includes(a) || a.startsWith('.'));

    if (!token.exclude) {
      positive = positive ? union(positive, argTypes) : uniq(argTypes);
    } else {
      negative = negative ? union(negative, argTypes) : uniq(argTypes);
    }
  }

  return [positive, negative];
}

/**
 * @param {string[]} types
 * @param {string} attTable
 * @returns {string|null}
 */
function fileTypesToAggregate(types, attTable) {
  if (commonFileTypes.every((t) => types.includes(t))) {
    // Any type is valid
    return `coalesce(bool_or(${attTable}.media_type is not null), false)`;
  }

  return `coalesce(bool_or(${orJoin(
    types.map((t) => {
      if (t.startsWith('.')) {
        // This is a file extension
        return pgFormat(
          `lower(reverse(split_part(reverse(${attTable}.file_name), '.', 1))) = %L`,
          t.replace(/^\./, ''),
        );
      }

      // This is a media type
      return pgFormat(`${attTable}.media_type = %L`, t);
    }),
  )}), false)`;
}

function hasTypesToAggregate(types, attTable, articleTable) {
  const fileTypes = types.filter((type) => type !== 'article');

  return orJoin([
    types.includes('article') && `bool_or(${articleTable}.uid is not null)`,
    fileTypes.length > 0 && fileTypesToAggregate(fileTypes, attTable),
  ]);
}

function hasTypesFiltersSQL(positiveTypes, negativeTypes, attTable, articleTable) {
  return andJoin([
    positiveTypes && hasTypesToAggregate(positiveTypes, attTable, articleTable),
    negativeTypes && sqlNot(hasTypesToAggregate(negativeTypes, attTable, articleTable)),
  ]);
}

export function namesToIds(list, accountsMap) {
  list.items = list.items.map((name) => accountsMap[name] && accountsMap[name].id).filter(Boolean);
  return list;
}

export function isNonTrivialSQL(sql) {
  return sql && sql !== 'true' && sql !== 'false';
}

export function joinLines(textLines, joiner = '') {
  return textLines.filter(Boolean).join(joiner ? `\n${joiner}\n` : '\n');
}
