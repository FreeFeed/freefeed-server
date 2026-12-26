/* global $pg_database */
import expect from 'unexpected';

import cleanDB from '../dbCleaner';
import { getSingleton } from '../../app/app';
import { DummyPublisher } from '../../app/pubsub';
import { dbAdapter, PubSub } from '../../app/models';

import * as funcTestHelper from './functional_test_helper';

describe('SearchController', () => {
  before(async () => {
    await getSingleton();
    PubSub.setPublisher(new DummyPublisher());
    await cleanDB($pg_database);
  });

  describe('#search()', () => {
    let lunaContext = {};
    let marsContext = {};
    let venusContext = {};
    const anonContext = {};

    before(async () => {
      [lunaContext, marsContext, venusContext] = await funcTestHelper.createTestUsers([
        'luna',
        'mars',
        'venus',
      ]);
      await Promise.all([
        funcTestHelper.createPostWithCommentsDisabled(lunaContext, 'hello from luna', false),
        funcTestHelper.createPostWithCommentsDisabled(lunaContext, '#hashTagA from luna', false),
        funcTestHelper.createPostWithCommentsDisabled(marsContext, 'hello from mars', false),
      ]);
      await funcTestHelper.createPostWithCommentsDisabled(
        lunaContext,
        '#hashtaga from luna again',
        false,
      );
      await funcTestHelper.createPostWithCommentsDisabled(
        marsContext,
        'É apenas uma publicação de testes'.normalize('NFD'),
        false,
      );
    });

    it('should search posts', async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'hello');
      expect(response, 'to satisfy', { posts: [{}, {}] });
    });

    it('should return the linked article when its title matches', async () => {
      const article = await dbAdapter.createArticle({
        author_id: lunaContext.user.id,
        digest: 'Nebula digest',
        body: '# Quasar article',
      });
      const post = await funcTestHelper.justCreatePost(lunaContext, 'Article announcement');
      await article.setPost(post.id);

      const response = await funcTestHelper.performSearch(venusContext, 'quasar');

      expect(response, 'to satisfy', {
        posts: [{ id: post.id, articleId: article.id }],
        articles: [{ id: article.id, title: 'Quasar article', digest: 'Nebula digest' }],
      });
    });

    it('should return empty response on empty query', async () => {
      const response = await funcTestHelper.performSearch(venusContext, '');
      expect(response, 'to satisfy', { posts: [] });
    });

    it('should search posts by non-normalized unicode query', async () => {
      const response = await funcTestHelper.performSearch(
        venusContext,
        '"publicação"'.normalize('NFD'),
      );
      expect(response, 'to satisfy', { posts: [{}] });
    });

    it("should search user's posts", async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'from:luna hello');
      expect(response, 'to satisfy', { posts: [{ body: 'hello from luna' }] });
    });

    it('should search own posts with from:me', async () => {
      const response = await funcTestHelper.performSearch(lunaContext, 'from:me hello');
      expect(response, 'to satisfy', { posts: [{ body: 'hello from luna' }] });
    });

    it("should search in user's posts using 'author'", async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'author:luna hello');
      expect(response, 'to satisfy', { posts: [{ body: 'hello from luna' }] });
    });

    it("should search in user's posts using 'by'", async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'by:luna hello');
      expect(response, 'to satisfy', { posts: [{ body: 'hello from luna' }] });
    });

    // Anonymous search is disabled
    xit('should not search anonymously with from:me', async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'from:me hello');
      expect(response, 'to have key', 'err');
    });

    it('should search hashtags with different casing', async () => {
      const response = await funcTestHelper.performSearch(venusContext, '#hashtaga');
      expect(response, 'to satisfy', { posts: [{}, {}] });
    });

    it('should return first page with isLastPage = false', async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'from luna', {
        limit: 2,
        offset: 0,
      });
      expect(response, 'to satisfy', { isLastPage: false });
    });

    it('should return last page with isLastPage = true', async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'from luna', {
        limit: 2,
        offset: 2,
      });
      expect(response, 'to satisfy', { isLastPage: true });
    });

    it('should return the only page with isLastPage = true', async () => {
      const response = await funcTestHelper.performSearch(venusContext, 'from luna');
      expect(response, 'to satisfy', { isLastPage: true });
    });

    describe('Luna is private', () => {
      before(async () => {
        await funcTestHelper.goPrivate(lunaContext);
      });

      it(`should search user's posts`, async () => {
        const response = await funcTestHelper.performSearch(lunaContext, 'from:luna hello');
        expect(response, 'to satisfy', { posts: [{ body: 'hello from luna' }] });
      });

      it('should search own posts with from:me', async () => {
        const response = await funcTestHelper.performSearch(lunaContext, 'from:me hello');
        expect(response, 'to satisfy', { posts: [{ body: 'hello from luna' }] });
      });
    });

    describe('There is a group', () => {
      let group;
      before(async () => {
        group = await funcTestHelper.createGroupAsync(lunaContext, 'lunagroup');
        await funcTestHelper.subscribeToAsync(marsContext, group);
        await Promise.all([
          funcTestHelper.createAndReturnPostToFeed(
            group,
            lunaContext,
            'hello from luna to lunagroup',
          ),
          funcTestHelper.createAndReturnPostToFeed(
            group,
            marsContext,
            'hello from mars to lunagroup',
          ),
        ]);
      });

      it('should find only post to group', async () => {
        await expect(
          funcTestHelper.performSearch(venusContext, 'from:luna group:lunagroup hello'),
          'when fulfilled',
          'to satisfy',
          { posts: [{ body: 'hello from luna to lunagroup' }] },
        );
        await expect(
          funcTestHelper.performSearch(lunaContext, 'from:me group:lunagroup hello'),
          'when fulfilled',
          'to satisfy',
          { posts: [{ body: 'hello from luna to lunagroup' }] },
        );
      });

      // Anonymous search is disabled
      xdescribe('Group is protected, Luna is public', () => {
        before(async () => {
          await funcTestHelper.goPublic(lunaContext);
          await funcTestHelper.groupToProtected(group.group, lunaContext);
        });

        it('should not search for group posts as anonymous', async () => {
          await expect(
            funcTestHelper.performSearch(anonContext, 'group:lunagroup hello'),
            'when fulfilled',
            'to satisfy',
            { posts: [] },
          );
        });

        it('should not search for user posts in group as anonymous', async () => {
          await expect(
            funcTestHelper.performSearch(anonContext, 'from:luna hello'),
            'when fulfilled',
            'to satisfy',
            { posts: [{ body: 'hello from luna' }] },
          );
        });
      });
    });
  });
  describe('Search in account names and screennames', () => {
    let luna, mars, alice, post;
    before(async () => {
      await cleanDB($pg_database);

      [luna, mars, alice] = await funcTestHelper.createTestUsers(['luna', 'mars', 'somealicebob']);
      await luna.user.update({ screenName: 'Quick brown fox' });
      await mars.user.update({ screenName: 'Lazy dog' });
      await alice.user.update({ screenName: 'Cheshire cat' });

      post = await funcTestHelper.justCreatePost(luna, 'hello from luna');
    });

    it('should find account by screen name', async () => {
      const response = await funcTestHelper.performSearch(luna, 'quick');
      expect(response, 'to satisfy', {
        posts: [],
        foundUsers: [luna.user.id],
        users: [{ id: luna.user.id, screenName: 'Quick brown fox' }],
      });
    });

    it('should find account and post', async () => {
      const response = await funcTestHelper.performSearch(luna, 'luna');
      expect(response, 'to satisfy', {
        posts: [{ id: post.id }],
        foundUsers: [luna.user.id],
        users: [{ id: luna.user.id, screenName: 'Quick brown fox' }],
      });
    });

    it('should find username substring with a leading @', async () => {
      const response = await funcTestHelper.performSearch(luna, '@alice');
      expect(response, 'to satisfy', {
        posts: [],
        foundUsers: [alice.user.id],
        users: [{ id: alice.user.id, screenName: 'Cheshire cat' }],
      });
    });
  });

  describe('Search highlighting', () => {
    let luna;
    let mars;
    let venus;

    before(async () => {
      await cleanDB($pg_database);
      [luna, mars, venus] = await funcTestHelper.createTestUsers(['luna', 'mars', 'venus']);
    });

    function expectHighlightedText(text, ranges, expected) {
      expect(ranges, 'to have length', 1);
      const [[start, end]] = ranges;
      expect([start, end], 'to equal', [
        text.indexOf(expected),
        text.indexOf(expected) + expected.length,
      ]);
      expect(text.slice(start, end), 'to equal', expected);
    }

    async function fetchPostWithQuery(postId, query, viewer = luna) {
      const response = await funcTestHelper.performRequest(
        `/v2/posts/${postId}?maxComments=all&qs=${encodeURIComponent(query)}`,
        { headers: funcTestHelper.authHeaders(viewer) },
      );
      expect(response.status, 'to equal', 200);
      return await response.json();
    }

    function createCommentsSequentially(author, postId, bodies) {
      return bodies.reduce(async (accPromise, body) => {
        const acc = await accPromise;
        acc.push(await funcTestHelper.justCreateComment(author, postId, body));
        return acc;
      }, Promise.resolve([]));
    }

    it('returns exact ranges for matching post, comment, and linked article text', async () => {
      const postBody = '🐱 Post quasar';
      const commentBody = 'Comment quasar';
      const articleTitle = 'Title quasar';
      const articleDigest = 'Digest quasar';
      const post = await funcTestHelper.justCreatePost(luna, postBody);
      const comment = await funcTestHelper.justCreateComment(mars, post.id, commentBody);
      const article = await dbAdapter.createArticle({
        author_id: luna.user.id,
        digest: articleDigest,
        body: `# ${articleTitle}`,
      });
      await article.setPost(post.id);

      const result = await funcTestHelper.performSearch(mars, 'quasar');
      const highlights = result.searchHighlights;

      expect(highlights.posts[post.id].body, 'to have length', 1);
      expectHighlightedText(postBody, highlights.posts[post.id].body, 'quasar');
      expect(highlights.comments[comment.id].body, 'to have length', 1);
      expectHighlightedText(commentBody, highlights.comments[comment.id].body, 'quasar');
      expect(highlights.articles[article.id].title, 'to have length', 1);
      expectHighlightedText(articleTitle, highlights.articles[article.id].title, 'quasar');
      expect(highlights.articles[article.id].digest, 'to have length', 1);
      expectHighlightedText(articleDigest, highlights.articles[article.id].digest, 'quasar');
    });

    it('highlights results of a query with the "me" username', async () => {
      const post = await funcTestHelper.justCreatePost(luna, 'selfmatch post');
      const comment = await funcTestHelper.justCreateComment(mars, post.id, 'selfmatch reply');

      const result = await funcTestHelper.performSearch(mars, 'selfmatch in-comments: author:me');

      expect(
        result.posts.map((p) => p.id),
        'to equal',
        [post.id],
      );
      expectHighlightedText(
        'selfmatch reply',
        result.searchHighlights.comments[comment.id].body,
        'selfmatch',
      );
    });

    it('counts matching folded comments', async () => {
      const post = await funcTestHelper.justCreatePost(luna, 'Folded thread');

      await createCommentsSequentially(mars, post.id, [
        'visible intro',
        'foldedmatch one',
        'folded unrelated',
        'foldedmatch two',
        'visible outro',
      ]);

      const result = await funcTestHelper.performSearch(luna, 'foldedmatch');
      const matchingPost = result.posts.find(({ id }) => id === post.id);
      expect(matchingPost.omittedComments, 'to equal', 3);
      expect(result.searchHighlights.posts[post.id].omittedMatchedComments, 'to equal', 2);
    });

    it('omits highlights for post-only filters and empty queries', async () => {
      await funcTestHelper.justCreatePost(luna, 'filter target');

      const filtered = await funcTestHelper.performSearch(mars, 'from:luna');
      expect(filtered, 'not to have property', 'searchHighlights');
      const empty = await funcTestHelper.performSearch(mars, '');
      expect(empty, 'not to have property', 'searchHighlights');
    });

    it('returns post and all comment highlights when comments are unfolded', async () => {
      const postBody = 'Post unfoldword';
      const post = await funcTestHelper.justCreatePost(luna, postBody);
      const comments = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          funcTestHelper.justCreateComment(mars, post.id, `unfoldword ${index}`),
        ),
      );

      const result = await fetchPostWithQuery(post.id, 'unfoldword');
      const highlights = result.searchHighlights;
      expectHighlightedText(postBody, highlights.posts[post.id].body, 'unfoldword');

      for (const comment of comments) {
        expectHighlightedText(comment.body, highlights.comments[comment.id].body, 'unfoldword');
      }

      expect(Object.keys(highlights.comments), 'to have length', 5);
    });

    it('marks comments selected by non-text search operators', async () => {
      const post = await funcTestHelper.justCreatePost(luna, 'No matching text');
      const likedComment = await funcTestHelper.justCreateComment(
        mars,
        post.id,
        'liked without query',
      );
      const authoredComment = await funcTestHelper.justCreateComment(
        mars,
        post.id,
        'authored without query',
      );
      await funcTestHelper.justLikeComment(likedComment, mars);

      const likedResult = await fetchPostWithQuery(post.id, 'cliked-by:mars');
      expect(likedResult.searchHighlights.comments[likedComment.id], 'to equal', {});
      expect(likedResult.searchHighlights.comments, 'not to have property', authoredComment.id);

      const authoredResult = await fetchPostWithQuery(post.id, 'in-comments: author:mars');
      expect(authoredResult.searchHighlights.comments[likedComment.id], 'to equal', {});
      expect(authoredResult.searchHighlights.comments[authoredComment.id], 'to equal', {});
    });

    it('keeps post loading successful when qs is restricted or too complex', async () => {
      const post = await funcTestHelper.justCreatePost(luna, 'Normal post payload');
      const restricted = await fetchPostWithQuery(post.id, 'Normal in-my:saves', null);
      expect(restricted.posts.id, 'to equal', post.id);
      expect(restricted, 'not to have property', 'searchHighlights');

      const tooComplex = Array(100).fill('Normal').join(' ');
      const complex = await fetchPostWithQuery(post.id, tooComplex);
      expect(complex.posts.id, 'to equal', post.id);
      expect(complex, 'not to have property', 'searchHighlights');
    });

    it('returns highlights on visible threads when viewer is blocked by another user', async () => {
      const postBody = 'Post blockedviewer';
      const post = await funcTestHelper.justCreatePost(luna, postBody);
      const comments = await createCommentsSequentially(luna, post.id, [
        'Visible blockedviewer',
        'Folded blockedviewer one',
        'Folded unrelated',
        'Folded blockedviewer two',
        'Tail unrelated',
      ]);

      await funcTestHelper.banUser(venus, mars);

      try {
        const searchResult = await funcTestHelper.performSearch(mars, 'blockedviewer');
        expectHighlightedText(
          postBody,
          searchResult.searchHighlights.posts[post.id].body,
          'blockedviewer',
        );
        expect(searchResult.searchHighlights.posts[post.id].omittedMatchedComments, 'to equal', 2);
        expectHighlightedText(
          comments[0].body,
          searchResult.searchHighlights.comments[comments[0].id].body,
          'blockedviewer',
        );

        const postResult = await fetchPostWithQuery(post.id, 'blockedviewer', mars);
        expectHighlightedText(
          postBody,
          postResult.searchHighlights.posts[post.id].body,
          'blockedviewer',
        );
        expect(Object.keys(postResult.searchHighlights.comments), 'to have length', 3);
      } finally {
        await funcTestHelper.unbanUser(venus, mars);
      }
    });

    it('returns search results without highlights when highlighting fails', async () => {
      const post = await funcTestHelper.justCreatePost(luna, 'fallbackword post');
      const { getSearchHighlights } = dbAdapter;
      dbAdapter.getSearchHighlights = () => Promise.reject(new Error('highlight failed'));

      try {
        const searchResponse = await funcTestHelper.performRequest('/v2/search?qs=fallbackword', {
          headers: funcTestHelper.authHeaders(luna),
        });
        expect(searchResponse.status, 'to equal', 200);
        const searchResult = await searchResponse.json();
        expect(
          searchResult.posts.map((p) => p.id),
          'to equal',
          [post.id],
        );
        expect(searchResult, 'not to have property', 'searchHighlights');

        const postResponse = await funcTestHelper.performRequest(
          `/v2/posts/${post.id}?qs=fallbackword`,
          { headers: funcTestHelper.authHeaders(luna) },
        );
        expect(postResponse.status, 'to equal', 200);
        const postResult = await postResponse.json();
        expect(postResult.posts.id, 'to equal', post.id);
        expect(postResult, 'not to have property', 'searchHighlights');
      } finally {
        dbAdapter.getSearchHighlights = getSearchHighlights;
      }
    });

    it('does not disclose hidden comment likes from banned users via cliked-by or clikes', async () => {
      const post = await funcTestHelper.justCreatePost(luna, 'Hidden likes thread');
      const comments = await createCommentsSequentially(luna, post.id, [
        'probe visible',
        'folded hidden like',
        'folded plain one',
        'folded plain two',
        'visible tail',
      ]);

      await funcTestHelper.justLikeComment(comments[0], mars);
      await funcTestHelper.justLikeComment(comments[1], mars);
      await funcTestHelper.banUser(venus, mars);

      try {
        const byLiker = await fetchPostWithQuery(post.id, 'cliked-by:mars', venus);
        expect(byLiker, 'not to have property', 'searchHighlights');

        const byCount = await fetchPostWithQuery(post.id, 'clikes:>0', venus);
        expect(byCount, 'not to have property', 'searchHighlights');

        const negatedLiker = await fetchPostWithQuery(post.id, 'probe -cliked-by:mars', venus);
        expectHighlightedText(
          comments[0].body,
          negatedLiker.searchHighlights.comments[comments[0].id].body,
          'probe',
        );

        const foldedResp = await funcTestHelper.performRequest(
          `/v2/posts/${post.id}?qs=${encodeURIComponent('cliked-by:mars')}`,
          { headers: funcTestHelper.authHeaders(venus) },
        );
        expect(foldedResp.status, 'to equal', 200);
        const foldedData = await foldedResp.json();
        expect(foldedData, 'not to have property', 'searchHighlights');
      } finally {
        await funcTestHelper.unbanUser(venus, mars);
      }
    });
  });
});
