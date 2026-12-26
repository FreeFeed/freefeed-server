import { beforeEach, describe, it } from 'mocha';
import unexpected from 'unexpected';

import { dbAdapter } from '../../../../app/models';
import { GONE_DELETION } from '../../../../app/models/user';
import cleanDB from '../../../dbCleaner';
import { createComment, createPost } from '../../helpers/posts-and-comments';
import { createUsers } from '../../helpers/users';
import type { UUID } from '../../../../app/support/types';

type TextEntity = { id: UUID; body: string; omittedComments?: number };
type ArticleEntity = { id: UUID; title: string; digest: string };
type HighlightInput = {
  posts?: TextEntity[];
  comments?: TextEntity[];
  articles?: ArticleEntity[];
};

const expect = unexpected.clone();

describe('Search highlights', () => {
  beforeEach(() => cleanDB(dbAdapter.database));

  const highlight = (
    query: string,
    { posts = [], comments = [], articles = [] }: HighlightInput = {},
    options: Parameters<typeof dbAdapter.getSearchHighlights>[2] = {},
  ) => dbAdapter.getSearchHighlights(query, { posts, comments, articles }, options);

  const postEntity = (post: TextEntity, omittedComments = 0): TextEntity => ({
    id: post.id,
    body: post.body,
    omittedComments,
  });

  const commentEntity = (comment: TextEntity): TextEntity => ({
    id: comment.id,
    body: comment.body,
  });

  it('returns null for post-level filters and standalone negations', async () => {
    const [luna, mars] = await createUsers(['luna', 'mars']);
    const post = await createPost(luna, 'A harmless post about cats');
    const comment = await createComment(mars, post, 'A harmless dog comment');
    const data = { posts: [postEntity(post)], comments: [commentEntity(comment)] };
    const queries = [
      'from:luna',
      'commented-by:mars',
      'liked-by:mars',
      'has:image',
      'is:public',
      'post-date:2020-01-01..2030-01-01',
      'in-body: author:luna',
      'in-body: date:2020-01-01..2030-01-01',
      'from:luna -author:mars',
      '-cliked-by:mars',
      'from:luna -dog',
      'in-comments: -author:mars',
    ];

    await Promise.all(
      queries.map(async (query) => {
        expect(await highlight(query, data), 'to be null');
      }),
    );
  });

  it('selects visible comments with comment operators and counts only omitted visible matches', async () => {
    const [owner, alice, venus, banned] = await createUsers(['owner', 'alice', 'venus', 'banned']);
    const post = await createPost(owner, 'Plain post');
    const visible = await createComment(alice, post, 'Visible marker');
    await createComment(alice, post, 'Folded marker');
    const foldedByLikes = await createComment(alice, post, 'Liked marker');
    const deleted = await createComment(alice, post, 'Deleted marker');
    await createComment(banned, post, 'Banned marker');
    await dbAdapter.createCommentLike(visible.id, venus.id);
    await dbAdapter.createCommentLike(foldedByLikes.id, venus.id);
    await dbAdapter.database.raw('update comments set to_delete = true where uid = :uid', {
      uid: deleted.id,
    });
    await owner.ban(banned.username);

    const visibleData = {
      posts: [postEntity(post, 4)],
      comments: [commentEntity(visible)],
    };
    const byAuthor = await highlight('author:alice', visibleData, { viewerId: owner.id });
    expect(byAuthor?.comments?.[visible.id], 'to equal', {});
    expect(byAuthor?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 2);

    const byDate = await highlight('date:2020-01-01..2030-01-01', visibleData, {
      viewerId: owner.id,
    });
    expect(byDate?.comments?.[visible.id], 'to equal', {});
    expect(byDate?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 2);

    const byLikes = await highlight('clikes:>0', visibleData, { viewerId: owner.id });
    expect(byLikes?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 1);
    expect(byLikes?.comments?.[visible.id], 'to equal', {});
    expect(
      await highlight('in-comments: clikes:>0', visibleData, { viewerId: owner.id }),
      'to satisfy',
      {
        comments: { [visible.id]: {} },
      },
    );

    const byLiker = await highlight('cliked-by:venus', visibleData, { viewerId: owner.id });
    expect(byLiker?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 1);
    expect(byLiker?.comments?.[visible.id], 'to equal', {});
    expect(
      await highlight('in-comments: cliked-by:venus', visibleData, { viewerId: owner.id }),
      'to satisfy',
      {
        comments: { [visible.id]: {} },
      },
    );
  });

  it('highlights PostgreSQL text matches in posts and comments at exact UTF-16 ranges', async () => {
    const [alice, bob] = await createUsers(['alice', 'bob']);
    const scenarios: [string, string, [number, number, string][]][] = [
      ['cat', 'A cat sits', [[2, 5, 'cat']]],
      [
        'cat | dog',
        'cat and dog',
        [
          [0, 3, 'cat'],
          [8, 11, 'dog'],
        ],
      ],
      ['"quick brown"', 'the quick brown fox', [[4, 15, 'quick brown']]],
      ['cat + dog', 'cat dog', [[0, 7, 'cat dog']]],
      [
        'cat*',
        'cat and cat',
        [
          [0, 3, 'cat'],
          [8, 11, 'cat'],
        ],
      ],
      ['#tag_name', 'A #tag_name here', [[2, 11, '#tag_name']]],
      ['@mention', 'Hi @mention!', [[3, 11, '@mention']]],
      [
        'кот',
        'Read https://ru.wikipedia.org/wiki/%D0%9A%D0%BE%D1%82 today',
        [[5, 53, 'https://ru.wikipedia.org/wiki/%D0%9A%D0%BE%D1%82']],
      ],
      ['publicacao', '🐱 É apenas uma publicação', [[16, 26, 'publicação']]],
    ];

    await Promise.all(
      scenarios.map(async ([query, body, expected]) => {
        const post = await createPost(alice, body);
        const comment = await createComment(bob, post, body);
        const result = await highlight(query, {
          posts: [postEntity(post)],
          comments: [commentEntity(comment)],
        });
        expect(
          result?.posts?.[post.id]?.body,
          'to equal',
          expected.map(([start, end]) => [start, end]),
        );
        expect(
          result?.comments?.[comment.id]?.body,
          'to equal',
          expected.map(([start, end]) => [start, end]),
        );

        for (const [start, end, substring] of expected) {
          expect(body.slice(start, end), 'to equal', substring);
        }
      }),
    );
  });

  it('caps the number of matched comments by maxComments', async () => {
    const [alice] = await createUsers(['alice']);
    const post = await createPost(alice, 'Plain post');
    const unrelated = await createComment(alice, post, 'unrelated');
    const first = await createComment(alice, post, 'marker one');
    const second = await createComment(alice, post, 'marker two');
    const third = await createComment(alice, post, 'marker three');
    const data = { comments: [unrelated, first, second, third].map(commentEntity) };

    // Non-matching comments don't consume the limit
    const all = await highlight('marker', data, { maxComments: 3 });
    expect(all?.comments, 'to only have keys', [first.id, second.id, third.id]);

    const capped = await highlight('marker', data, { maxComments: 2 });
    expect(capped?.comments, 'to only have keys', [first.id, second.id]);

    await expect(highlight('marker', data, { maxComments: 0 }), 'to be rejected');
  });

  it('counts omitted matches independently of the maxComments cap', async () => {
    const [alice] = await createUsers(['alice']);
    const post = await createPost(alice, 'Plain post');
    const first = await createComment(alice, post, 'marker one');
    const second = await createComment(alice, post, 'marker two');
    const third = await createComment(alice, post, 'marker three');
    await createComment(alice, post, 'folded marker one');
    await createComment(alice, post, 'folded marker two');
    const data = {
      posts: [postEntity(post, 2)],
      comments: [first, second, third].map(commentEntity),
    };

    const capped = await highlight('marker', data, { maxComments: 2 });
    expect(capped?.comments, 'to only have keys', [first.id, second.id]);
    expect(capped?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 2);
  });

  it('counts omitted matches when no comments are serialized', async () => {
    const [alice] = await createUsers(['alice']);
    const post = await createPost(alice, 'Plain post');
    await createComment(alice, post, 'marker one');
    await createComment(alice, post, 'unrelated');
    await createComment(alice, post, 'marker two');

    const result = await highlight('marker', {
      posts: [postEntity(post, 3)],
      comments: [],
    });
    expect(result, 'to equal', { posts: { [post.id]: { omittedMatchedComments: 2 } } });
  });

  it('gives the same results with a shared search context', async () => {
    const [alice, bob] = await createUsers(['alice', 'bob']);
    const post = await createPost(alice, 'marker post');
    const own = await createComment(bob, post, 'marker by bob');
    const other = await createComment(alice, post, 'marker by alice');
    const query = 'marker in-comments: author:me';
    const viewerId = bob.id;
    const data = { posts: [postEntity(post)], comments: [own, other].map(commentEntity) };
    const searchContext = dbAdapter.prepareSearchContext(query, { viewerId });

    const [postIds, accountIds, highlights] = await Promise.all([
      dbAdapter.search(query, { viewerId, searchContext }),
      dbAdapter.searchInAccounts(query, { viewerId, searchContext }),
      highlight(query, data, { viewerId, searchContext }),
    ]);

    expect(postIds, 'to equal', [post.id]);
    expect(postIds, 'to equal', await dbAdapter.search(query, { viewerId }));
    expect(accountIds, 'to equal', await dbAdapter.searchInAccounts(query, { viewerId }));
    expect(highlights?.comments, 'to only have keys', [own.id]);
    expect(highlights, 'to equal', await highlight(query, data, { viewerId }));
  });

  it('highlights article title and digest independently', async () => {
    const [author] = await createUsers(['author']);
    const article = await dbAdapter.createArticle({
      author_id: author.id,
      digest: 'Digest nebula',
      body: '# Quasar title',
    });
    const post = await createPost(author, 'Article announcement');
    await article.setPost(post.id);
    const entity = { id: article.id, title: 'Quasar title', digest: 'Digest nebula' };

    const title = await highlight('quasar', { articles: [entity] });
    expect(title?.articles?.[article.id]?.title, 'to equal', [[0, 6]]);
    expect(title?.articles?.[article.id], 'not to have property', 'digest');
    expect(entity.title.slice(0, 6), 'to equal', 'Quasar');

    const digest = await highlight('nebula', { articles: [entity] });
    expect(digest?.articles?.[article.id]?.digest, 'to equal', [[7, 13]]);
    expect(digest?.articles?.[article.id], 'not to have property', 'title');
    expect(entity.digest.slice(7, 13), 'to equal', 'nebula');

    const both = await highlight('quasar | nebula', { articles: [entity] });
    expect(both?.articles?.[article.id]?.title, 'to equal', [[0, 6]]);
    expect(both?.articles?.[article.id]?.digest, 'to equal', [[7, 13]]);
  });

  it('applies common and in-comments scopes when highlighting text', async () => {
    const [alice, bob] = await createUsers(['alice', 'bob']);
    const alicePost = await createPost(alice, 'cat in Alice body');
    const aliceWithoutCat = await createComment(alice, alicePost, 'Alice comment');
    const aliceWithCat = await createComment(alice, alicePost, 'cat in Alice comment');
    const bobWithCat = await createComment(bob, alicePost, 'cat in Bob comment');
    const bobPost = await createPost(bob, 'cat in Bob body');
    const bobComment = await createComment(bob, bobPost, 'cat in Bob comment');
    const scopedAuthor = await highlight('cat author:alice', {
      posts: [postEntity(alicePost), postEntity(bobPost)],
      comments: [commentEntity(aliceWithCat), commentEntity(bobWithCat), commentEntity(bobComment)],
    });
    expect(scopedAuthor?.posts?.[alicePost.id]?.body, 'to equal', [[0, 3]]);
    expect(scopedAuthor?.comments?.[aliceWithCat.id]?.body, 'to equal', [[0, 3]]);
    expect(scopedAuthor?.comments, 'not to have property', bobWithCat.id);
    expect(scopedAuthor?.posts, 'not to have property', bobPost.id);
    expect(scopedAuthor?.comments, 'not to have property', bobComment.id);

    const commentsAuthor = await highlight('cat in-comments: author:alice', {
      posts: [postEntity(alicePost)],
      comments: [
        commentEntity(aliceWithoutCat),
        commentEntity(aliceWithCat),
        commentEntity(bobWithCat),
      ],
    });
    expect(commentsAuthor?.posts?.[alicePost.id]?.body, 'to equal', [[0, 3]]);
    expect(commentsAuthor?.comments?.[aliceWithoutCat.id], 'to equal', {});
    expect(commentsAuthor?.comments?.[aliceWithCat.id]?.body, 'to equal', [[0, 3]]);
    expect(commentsAuthor?.comments, 'not to have property', bobWithCat.id);

    const catAndDogPost = await createPost(alice, 'cat body');
    const dogComment = await createComment(alice, catAndDogPost, 'dog comment');
    const catDogComment = await createComment(alice, catAndDogPost, 'cat dog comment');
    const catComment = await createComment(alice, catAndDogPost, 'cat only comment');
    const mixed = await highlight('cat in-comments: dog', {
      posts: [postEntity(catAndDogPost)],
      comments: [
        commentEntity(dogComment),
        commentEntity(catDogComment),
        commentEntity(catComment),
      ],
    });
    expect(mixed?.posts?.[catAndDogPost.id]?.body, 'to equal', [[0, 3]]);
    expect(mixed?.comments?.[dogComment.id]?.body, 'to equal', [[0, 3]]);
    expect(mixed?.comments?.[catDogComment.id]?.body, 'to equal', [
      [0, 3],
      [4, 7],
    ]);
    expect(mixed?.comments, 'not to have property', catComment.id);

    const article = await dbAdapter.createArticle({
      author_id: alice.id,
      digest: 'cat digest',
      body: '# Cat article',
    });
    await article.setPost(alicePost.id);
    const bodyOnly = await highlight('in-body:cat', {
      posts: [postEntity(alicePost)],
      comments: [commentEntity(aliceWithCat)],
      articles: [{ id: article.id, title: 'Cat article', digest: 'cat digest' }],
    });
    expect(bodyOnly?.posts?.[alicePost.id]?.body, 'to equal', [[0, 3]]);
    expect(bodyOnly, 'not to have property', 'comments');
    expect(bodyOnly, 'not to have property', 'articles');

    const negativeAuthor = await highlight('cat -author:alice', {
      posts: [postEntity(alicePost), postEntity(bobPost)],
      comments: [commentEntity(aliceWithCat), commentEntity(bobWithCat), commentEntity(bobComment)],
    });
    expect(negativeAuthor?.posts, 'not to have property', alicePost.id);
    expect(negativeAuthor?.comments, 'not to have property', aliceWithCat.id);
    expect(negativeAuthor?.posts?.[bobPost.id]?.body, 'to equal', [[0, 3]]);
    expect(negativeAuthor?.comments?.[bobComment.id]?.body, 'to equal', [[0, 3]]);
  });

  it('supports blocked viewers and hides likes from banned or gone users', async () => {
    const [owner, viewer, blocker, bannedLiker, goneLiker] = await createUsers([
      'owner',
      'viewer',
      'blocker',
      'bannedliker',
      'goneliker',
    ]);
    const post = await createPost(owner, 'Visible thread');
    const visible = await createComment(owner, post, 'Visible probe');
    const folded = await createComment(owner, post, 'Folded probe');
    await dbAdapter.createCommentLike(visible.id, blocker.id);
    await dbAdapter.createCommentLike(visible.id, bannedLiker.id);
    await dbAdapter.createCommentLike(visible.id, goneLiker.id);
    await dbAdapter.createCommentLike(folded.id, bannedLiker.id);
    await blocker.ban(viewer.username);
    await viewer.ban(bannedLiker.username);
    await goneLiker.setGoneStatus(GONE_DELETION);

    const data = {
      posts: [postEntity(post, 1)],
      comments: [commentEntity(visible)],
    };

    const textResult = await highlight('probe', data, { viewerId: viewer.id });
    expect(textResult?.comments?.[visible.id]?.body, 'to equal', [[8, 13]]);
    expect(textResult?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 1);

    expect(await highlight('cliked-by:bannedliker', data, { viewerId: viewer.id }), 'to be null');
    expect(await highlight('cliked-by:blocker', data, { viewerId: viewer.id }), 'to be null');
    expect(await highlight('cliked-by:goneliker', data, { viewerId: viewer.id }), 'to be null');
    expect(await highlight('clikes:>0', data, { viewerId: viewer.id }), 'to be null');

    const negatedResult = await highlight('probe -cliked-by:bannedliker', data, {
      viewerId: viewer.id,
    });
    expect(negatedResult?.comments?.[visible.id]?.body, 'to equal', [[8, 13]]);
    expect(negatedResult?.posts?.[post.id]?.omittedMatchedComments, 'to equal', 1);
  });
});
