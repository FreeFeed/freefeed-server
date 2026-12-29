import { union, uniq } from 'lodash-es';
import pgFormat from 'pg-format';

import { IN_POSTS, IN_COMMENTS, InScope, SeqTexts, IN_CONTENT } from '../search/query-tokens';
import { Comment } from '../../models';
import { parseTSVector, parseTSQuery, evaluateTSQuery } from '../search/ts-eval';
import { findHighlightSpans } from '../search/highlight-spans';

import { sqlIn, sqlNot, andJoin, orJoin } from './utils';
import {
  walkInScope,
  isCondition,
  getTSQuery,
  getAuthorNames,
  contentDateSQL,
  countersFiltersSQL,
  namesToIds,
  isNonTrivialSQL,
  joinLines,
  assertViewerForAuthConditions,
} from './search';

///////////////////////////////////////////////////
// Search Highlights
///////////////////////////////////////////////////

const searchHighlightTrait = (superClass) =>
  class extends superClass {
    /**
     * Computes search highlight spans for already-serialized posts, comments,
     * and articles, plus `omittedMatchedComments` counts for folded threads.
     *
     * Returns `null` without querying the DB when the query contains only
     * post-level filters or standalone negations that highlight no entities.
     *
     * At most `maxComments` matched comments (the oldest ones) are highlighted.
     */
    async getSearchHighlights(
      query,
      { posts = [], comments = [], articles = [] } = {},
      { viewerId = null, maxQueryComplexity, maxComments = 500, searchContext } = {},
    ) {
      if (!Number.isInteger(maxComments) || maxComments <= 0) {
        throw new Error(`maxComments must be a positive integer`);
      }

      const { parsedQuery, getAccountsMap, getNotBannedSQLFabric } =
        searchContext ?? this.prepareSearchContext(query, { viewerId, maxQueryComplexity });

      assertViewerForAuthConditions(parsedQuery, viewerId);

      if (posts.length === 0 && comments.length === 0 && articles.length === 0) {
        return null;
      }

      const allContent = (scope) => (scope & IN_CONTENT) === IN_CONTENT;
      const postsOnly = (scope) => (scope & IN_CONTENT) === IN_POSTS;
      const commentsOnly = (scope) => (scope & IN_CONTENT) === IN_COMMENTS;
      const inComments = (scope) => Boolean(scope & IN_COMMENTS);

      // Decided without the accounts map: a query with nothing to highlight
      // returns null without touching the DB.
      const hasPositiveCommonText = hasPositiveTextTerm(parsedQuery, allContent);
      const hasPositivePostsOnlyText = hasPositiveTextTerm(parsedQuery, postsOnly);
      const hasPositiveCommentsOnlyText = hasPositiveTextTerm(parsedQuery, commentsOnly);
      const hasPositiveCommonComment =
        hasPositiveCommonText ||
        getAuthorNames(parsedQuery, allContent).inclusive ||
        hasPositiveCondition(parsedQuery, 'date', allContent);
      const hasPositiveCommentsOnly =
        hasPositiveCommentsOnlyText ||
        getAuthorNames(parsedQuery, commentsOnly).inclusive ||
        hasPositiveCondition(parsedQuery, 'date', commentsOnly) ||
        hasPositiveCondition(parsedQuery, 'clikes', inComments) ||
        hasPositiveCondition(parsedQuery, 'cliked-by', inComments);

      if (!(
        hasPositiveCommonText ||
        hasPositivePostsOnlyText ||
        hasPositiveCommonComment ||
        hasPositiveCommentsOnly
      )) {
        return null;
      }

      const accountsMap = await getAccountsMap();

      const commonTextQuery = getTSQuery(parsedQuery, allContent);
      const postsOnlyTextQuery = getTSQuery(parsedQuery, postsOnly);
      const commentsOnlyTextQuery = getTSQuery(parsedQuery, commentsOnly);
      const commonTextAuthors = namesToIds(getAuthorNames(parsedQuery, allContent), accountsMap);
      const postTextAuthors = namesToIds(getAuthorNames(parsedQuery, postsOnly), accountsMap);
      const commentTextAuthors = namesToIds(getAuthorNames(parsedQuery, commentsOnly), accountsMap);

      let parsedCommonQuery = null;
      let parsedPostsOnlyQuery = null;
      let parsedCommentsOnlyQuery = null;

      if (hasPositiveCommonText || hasPositivePostsOnlyText || hasPositiveCommentsOnlyText) {
        const queries = await this.database.getRow(
          joinLines([
            `select`,
            `(${hasPositiveCommonText && commonTextQuery ? commonTextQuery : "''"})::tsquery::text as common_query,`,
            `(${hasPositivePostsOnlyText && postsOnlyTextQuery ? postsOnlyTextQuery : "''"})::tsquery::text as posts_only_query,`,
            `(${hasPositiveCommentsOnlyText && commentsOnlyTextQuery ? commentsOnlyTextQuery : "''"})::tsquery::text as comments_only_query`,
          ]),
        );
        parsedCommonQuery = queries.common_query ? parseTSQuery(queries.common_query) : null;
        parsedPostsOnlyQuery = queries.posts_only_query
          ? parseTSQuery(queries.posts_only_query)
          : null;
        parsedCommentsOnlyQuery = queries.comments_only_query
          ? parseTSQuery(queries.comments_only_query)
          : null;
      }

      const postIds = posts.map((post) => post.id);
      const visibleCommentIds = comments.map((comment) => comment.id);
      const articleIds = articles.map((article) => article.id);
      const foldedPostIds = posts
        .filter((post) => (post.omittedComments ?? 0) > 0)
        .map((post) => post.id);

      // Resolve the ban-check SQL before starting any entity query, so no
      // promise is left without a rejection handler while awaiting it.
      const needsCommentHighlights =
        (hasPositiveCommonComment || hasPositiveCommentsOnly) &&
        (comments.length > 0 || foldedPostIds.length > 0);
      const notBannedSQLFabric = needsCommentHighlights ? await getNotBannedSQLFabric() : null;

      const postCommonCondSQL = andJoin([
        commonTextQuery && `p.body_tsvector @@ ${commonTextQuery}`,
        commonTextAuthors && sqlIn('p.user_id', commonTextAuthors),
        contentDateSQL(parsedQuery, 'p.created_at', allContent),
      ]);
      const postPostsOnlyCondSQL = andJoin([
        postsOnlyTextQuery && `p.body_tsvector @@ ${postsOnlyTextQuery}`,
        postTextAuthors && sqlIn('p.user_id', postTextAuthors),
        contentDateSQL(parsedQuery, 'p.created_at', postsOnly),
      ]);
      const postCommonMatchSQL = andJoin([postCommonCondSQL, postPostsOnlyCondSQL]);
      const matchesCommonExpr = hasPositiveCommonText ? postCommonMatchSQL : 'false';
      const matchesPostsOnlyExpr = hasPositivePostsOnlyText ? postPostsOnlyCondSQL : 'false';

      const postsPromise =
        posts.length > 0 && (hasPositiveCommonText || hasPositivePostsOnlyText)
          ? this.database.getAll(
              joinLines([
                `select p.uid, p.body_tsvector::text as body_tsvector,`,
                `(${matchesCommonExpr}) as matches_common, (${matchesPostsOnlyExpr}) as matches_posts_only`,
                `from posts p`,
                `where`,
                andJoin([
                  sqlUuidIn('p.uid', postIds),
                  orJoin([
                    hasPositiveCommonText && postCommonMatchSQL,
                    hasPositivePostsOnlyText && postPostsOnlyCondSQL,
                  ]),
                ]),
              ]),
            )
          : Promise.resolve([]);

      const articlesPromise =
        articles.length > 0 && hasPositiveCommonText
          ? this.database.getAll(
              joinLines([
                `select ar.uid, ar.title_tsvector::text as title_tsvector, ar.digest_tsvector::text as digest_tsvector`,
                `from articles ar join posts p on p.uid = ar.post_id`,
                `where`,
                andJoin([
                  sqlUuidIn('ar.uid', articleIds),
                  'not ar.to_delete',
                  commonTextAuthors && sqlIn('p.user_id', commonTextAuthors),
                  contentDateSQL(parsedQuery, 'p.created_at', allContent),
                  orJoin([
                    `ar.title_tsvector @@ ${commonTextQuery}`,
                    `ar.digest_tsvector @@ ${commonTextQuery}`,
                  ]),
                ]),
              ]),
            )
          : Promise.resolve([]);

      let commentVisibilitySQL;
      let commentCountersSQL;
      let useCommentCountersTable;
      let commentCommonCondSQL;
      let commentOnlyCondSQL;
      let commentMatchSQL;
      let visibleCommentsPromise = Promise.resolve([]);
      let foldedCommentsPromise = Promise.resolve([]);

      if (needsCommentHighlights) {
        commentVisibilitySQL = andJoin([
          'not c.to_delete',
          pgFormat('c.hide_type=%L', Comment.VISIBLE),
          notBannedSQLFabric('c'),
        ]);
        commentCountersSQL = countersFiltersSQL(
          parsedQuery,
          'clikes',
          'cc.likes_count',
          inComments,
        );
        useCommentCountersTable = isNonTrivialSQL(commentCountersSQL);
        commentCommonCondSQL = andJoin([
          commonTextQuery && `c.body_tsvector @@ ${commonTextQuery}`,
          commonTextAuthors && sqlIn('c.user_id', commonTextAuthors),
          contentDateSQL(parsedQuery, 'c.created_at', allContent),
        ]);
        commentOnlyCondSQL = andJoin([
          commentsOnlyTextQuery && `c.body_tsvector @@ ${commentsOnlyTextQuery}`,
          commentTextAuthors && sqlIn('c.user_id', commentTextAuthors),
          contentDateSQL(parsedQuery, 'c.created_at', commentsOnly),
          commentCountersSQL,
          perCommentClikedBySQL(parsedQuery, accountsMap, notBannedSQLFabric),
        ]);
        commentMatchSQL = hasPositiveCommentsOnly
          ? commentOnlyCondSQL
          : andJoin([commentCommonCondSQL, commentOnlyCondSQL]);

        const counterJoinSQL =
          useCommentCountersTable &&
          joinLines([
            `left join lateral (`,
            `  select count(*)::int as likes_count`,
            `  from comment_likes cl`,
            `  join users u on u.id = cl.user_id`,
            `  where`,
            `    cl.comment_id = c.id`,
            `    and ${notBannedSQLFabric('cl', 'p', true)}`,
            `    and u.gone_status is null`,
            `) cc on true`,
          ]);

        if (comments.length > 0) {
          const selectBodyVector =
            hasPositiveCommonText || hasPositiveCommentsOnlyText
              ? `, c.body_tsvector::text as body_tsvector`
              : '';
          visibleCommentsPromise = this.database.getAll(
            joinLines([
              `select c.uid, (${hasPositiveCommonText ? commentCommonCondSQL : 'false'}) as matches_common,`,
              `(${hasPositiveCommentsOnlyText ? commentOnlyCondSQL : 'false'}) as matches_comments_only${selectBodyVector}`,
              `from comments c`,
              `join posts p on p.uid = c.post_id`,
              counterJoinSQL,
              `where`,
              andJoin([
                sqlUuidIn('c.uid', visibleCommentIds),
                commentVisibilitySQL,
                commentMatchSQL,
              ]),
              `order by c.created_at, c.id`,
              `limit ${maxComments}`,
            ]),
          );
        }

        if (foldedPostIds.length > 0) {
          foldedCommentsPromise = this.database.getAll(
            joinLines([
              `select c.post_id, count(*)::int as cnt`,
              `from comments c`,
              `join posts p on p.uid = c.post_id`,
              counterJoinSQL,
              `where`,
              andJoin([
                sqlUuidIn('c.post_id', foldedPostIds),
                sqlUuidNotIn('c.uid', visibleCommentIds),
                commentVisibilitySQL,
                commentMatchSQL,
              ]),
              `group by c.post_id`,
            ]),
          );
        }
      }

      const [postRows, articleRows, visibleCommentRows, foldedCommentRows] = await Promise.all([
        postsPromise,
        articlesPromise,
        visibleCommentsPromise,
        foldedCommentsPromise,
      ]);

      const postsById = new Map(posts.map((post) => [post.id, post]));
      const commentsById = new Map(comments.map((comment) => [comment.id, comment]));
      const articlesById = new Map(articles.map((article) => [article.id, article]));
      const postsHighlights = {};
      const commentsHighlights = {};
      const articlesHighlights = {};

      for (const row of postRows) {
        const post = postsById.get(row.uid);
        const vector = parseTSVector(row.body_tsvector || '');
        const terms = [
          ...(row.matches_common && parsedCommonQuery
            ? evaluateTSQuery(vector, parsedCommonQuery) || []
            : []),
          ...(row.matches_posts_only && parsedPostsOnlyQuery
            ? evaluateTSQuery(vector, parsedPostsOnlyQuery) || []
            : []),
        ];
        const spans = post ? findHighlightSpans(post.body, terms) : [];

        if (spans.length > 0) {
          postsHighlights[row.uid] = { body: spans };
        }
      }

      for (const row of foldedCommentRows) {
        if (row.cnt > 0) {
          postsHighlights[row.post_id] = {
            ...postsHighlights[row.post_id],
            omittedMatchedComments: row.cnt,
          };
        }
      }

      for (const row of visibleCommentRows) {
        const comment = commentsById.get(row.uid);
        let spans = [];

        if (comment && row.body_tsvector) {
          const vector = parseTSVector(row.body_tsvector);
          const terms = [
            ...(row.matches_common && parsedCommonQuery
              ? evaluateTSQuery(vector, parsedCommonQuery) || []
              : []),
            ...(row.matches_comments_only && parsedCommentsOnlyQuery
              ? evaluateTSQuery(vector, parsedCommentsOnlyQuery) || []
              : []),
          ];
          spans = findHighlightSpans(comment.body, terms);
        }

        commentsHighlights[row.uid] = spans.length > 0 ? { body: spans } : {};
      }

      for (const row of articleRows) {
        const article = articlesById.get(row.uid);

        if (!article || !parsedCommonQuery) {
          continue;
        }

        const titleTerms =
          evaluateTSQuery(parseTSVector(row.title_tsvector || ''), parsedCommonQuery) || [];
        const digestTerms =
          evaluateTSQuery(parseTSVector(row.digest_tsvector || ''), parsedCommonQuery) || [];
        const titleSpans = findHighlightSpans(article.title, titleTerms);
        const digestSpans = findHighlightSpans(article.digest, digestTerms);

        if (titleSpans.length > 0 || digestSpans.length > 0) {
          articlesHighlights[row.uid] = {
            ...(titleSpans.length > 0 ? { title: titleSpans } : {}),
            ...(digestSpans.length > 0 ? { digest: digestSpans } : {}),
          };
        }
      }

      const highlights = {
        ...(Object.keys(postsHighlights).length > 0 ? { posts: postsHighlights } : {}),
        ...(Object.keys(commentsHighlights).length > 0 ? { comments: commentsHighlights } : {}),
        ...(Object.keys(articlesHighlights).length > 0 ? { articles: articlesHighlights } : {}),
      };

      return Object.keys(highlights).length > 0 ? highlights : null;
    }
  };

export default searchHighlightTrait;

// Unlike `IN (...)`, a single array literal stays compact for long lists of UUIDs
function sqlUuidIn(field, ids) {
  return ids.length > 0 ? pgFormat(`${field} = any(%L::uuid[])`, `{${ids.join(',')}}`) : 'false';
}

function sqlUuidNotIn(field, ids) {
  return sqlNot(sqlUuidIn(field, ids));
}

/** Returns true if any non-excluded text leaf exists within `scopeFilter`. */
function hasPositiveTextTerm(tokens, scopeFilter) {
  let found = false;

  walkInScope(tokens, scopeFilter, (token) => {
    if (token instanceof SeqTexts) {
      found ||= token.children.some((anyText) => anyText.children.some((t) => !t.exclude));
    }

    if (token instanceof InScope) {
      found ||= token.text.children.some((t) => !t.exclude);
    }
  });

  return found;
}

/** Returns true if any non-excluded `condition` token exists within `scopeFilter`. */
function hasPositiveCondition(tokens, condition, scopeFilter) {
  let found = false;
  walkInScope(tokens, scopeFilter, (token) => {
    found ||= isCondition(token, condition) && !token.exclude;
  });
  return found;
}

/**
 * Builds a per-comment SQL predicate (`exists` / `not exists` on `comment_likes`)
 * for `cliked-by:` filters in comment scope, mirroring `getClikesAuthorsSQL`.
 */
function perCommentClikedBySQL(tokens, accountsMap, notBannedSQLFabric) {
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

  const posIds = positive?.map((n) => accountsMap[n]?.intId).filter(Boolean);
  const negIds = negative?.map((n) => accountsMap[n]?.intId).filter(Boolean);
  const likeVisibilitySQL = andJoin([notBannedSQLFabric('cl', 'p', true), 'u.gone_status is null']);
  const posSQL =
    positive &&
    (posIds.length > 0
      ? `exists (select 1 from comment_likes cl join users u on u.id = cl.user_id where cl.comment_id = c.id and ${sqlIn('cl.user_id', posIds)} and ${likeVisibilitySQL})`
      : 'false');
  const negSQL =
    negIds?.length > 0 &&
    `not exists (select 1 from comment_likes cl join users u on u.id = cl.user_id where cl.comment_id = c.id and ${sqlIn('cl.user_id', negIds)} and ${likeVisibilitySQL})`;

  return andJoin([posSQL, negSQL]);
}
