# Search Highlighting

This document describes server-side search result highlighting in `freefeed-server` (and the planned client integration in `freefeed-react-client`).

**Implementation status:**

- **Implemented (`freefeed-server`):** post bodies, comments (text spans and whole-comment markers), folded comment match counts (`omittedMatchedComments`), and linked articles (`title`, `digest`) on `GET /v2/search` and `GET /v2/posts/:postId?qs=...`.
- **Deferred:** account highlighting (`searchHighlights.users`) and client-side rendering in `freefeed-react-client`.

## 1. Motivation

Currently, highlighting is performed entirely on the client (`search-highlighter-lib.js`) using regex heuristics and JS stemmers (`porter-stemmer`, `ru-stemmer`). This diverges from PostgreSQL full-text search in several ways:

- JS stemmers do not match PostgreSQL's `pg_catalog.russian` dictionary, stop words, or hyphenated word handling.
- The client parser ignores scopes (`in-body:`, `in-comments:`, `in-users:`), negations (`-word`), boolean/proximity operators (`|`, `+`), and non-text comment filters (`author:`, `clikes:`, `cliked-by:`, `date:`).
- PostgreSQL's built-in `ts_headline` is not usable because `to_tsvector_with_exact` combines two text search configurations (`pg_catalog.russian` + `simple` with `=` prefixes) on top of JS preprocessing (`normalizeText`, hashtags without `_`/`-`, `@mentions`, `linkToText`, UUIDs). It also injects HTML into raw text, which breaks client-side `Linkify` (`prettyLink`, spoilers, code blocks).
- Returning matched terms for clients to re-match locally would force every first-party and third-party client to re-implement text normalization, Unicode word boundaries, `#hashtag` separator folding, phrase matching, and URL decoding.

Instead, the server computes exact character ranges `[start, end)` in UTF-16 code units and returns them in a dedicated top-level `searchHighlights` block.

## 2. Core Idea

Highlighting is split into two layers:

1. **Entity matching** — determining which specific entities (post body, specific comments, linked article title/digest, accounts) actually matched the query.
2. **Span computation** — computing exact, non-overlapping `[start, end)` highlight ranges (UTF-16 code units) in the raw text of each serialized entity.

### Leveraging `to_tsvector_with_exact`

`to_tsvector_with_exact` stores the exact normalized word form with a `=` prefix at the **same position** as its stemmed lexeme:

```text
'=fox':1 '=jumps':2 '=over':3 'fox':1 'jump':2
```

Hashtags (`'#котокафе':10`), mentions (`'@alice':12`), and UUIDs are also stored at their corresponding positions.

Rather than trying to re-implement PostgreSQL's C tokenizer to map `tsvector` lexeme positions directly back to raw character offsets, the server works in two simple steps per matched serialized text:

1. **Evaluate `tsvector × tsquery`** to verify whether the text matched and extract the exact normalized words/phrases (`=...`, `#...`, `@...`, UUID) from the matched positions in `tsvector`.
2. **Locate those extracted terms in the raw text** on the server using `tokenize(text)` + `normalizeWithMap(text)`, producing sorted, merged `[start, end)` ranges in UTF-16 code units.

This keeps all search-semantics and text-matching logic in one place on the server while delivering a simple, portable offset format to all clients.

## 3. Operators, Scopes, and Entity Matching

Search operators fall into three classes that mirror `app/support/DbAdapter/search.js` and are reused by `app/support/DbAdapter/search-highlight.js`.

### 3.1. Post-level Filters (no sub-entity highlighting)

These operators filter posts as a whole. When a query consists solely of these operators, no individual comments or text spans are highlighted:

- `from:` (post author)
- `in:` / `group:`, `in-my:`, `to:` (feeds)
- `commented-by:`, `liked-by:` (post feed membership via `p.feed_ids`)
- `is:` (privacy)
- `has:` / `with:` (attachments / linked article)
- `likes:`, `comments:` (post counters)
- `post-date:` (post creation date)
- `in-body: author:`, `in-body: date:` (equivalent to `from:` and `post-date:`)

### 3.2. Comment-Selecting Operators (highlight comment block)

These operators select specific comments. Matched comments are highlighted as a whole (e.g., background/border accent), even if the query has no text terms:

| Operator | Common scope | `in-comments:` scope | Highlighting |
|---|---|---|---|
| `author:` / `by:` | Posts/articles **or** comments by author | Comments by author | Matched comments |
| `date:` | Posts **or** comments in date range | Comments in date range | Matched comments |
| `clikes:` | Applies in common scope (`scope & IN_COMMENTS`); ignored in `in-body:` | Comments matching like count | Matched comments |
| `cliked-by:` | Applies in common scope (`scope & IN_COMMENTS`); ignored in `in-body:` | Comments liked by user | Matched comments |

### 3.3. Text Terms (highlight entity + spans)

Words, `"exact phrases"`, `prefix*`, `#hashtags`, `@mentions`, links, UUIDs, and local scope terms (`in-body:...`, `in-comments:...`):

- **Post body / article title & digest:** highlight matched text spans only (the post body is already the primary visible element of a card).
- **Comments:** highlight both the comment block and the matched text spans inside it.
- Combined with comment-selecting operators via `AND` on the same comment: for `cat author:alice`, only Alice's comments containing `cat` are highlighted (Bob's comment with `cat` and Alice's comment without `cat` are not).

### 3.4. Negations

- **With a positive condition in the same scope** (e.g., `cat -author:alice`, `clikes:>5 -author:alice`, `cat -dog`): negations narrow the set of matched comments/entities. Negated text terms never contribute to highlight spans.
- **Without any positive comment condition** (e.g., `from:bob -author:alice`, `-cliked-by:alice`): negations do **not** trigger comment highlighting, avoiding highlighting almost every comment in a thread.

### 3.5. Mixed Scopes

A query can match different parts of a post under different scopes, e.g., `cat in-comments: author:alice`:

- **Post body:** `matches_common` requires both common-scope conditions (`commonTextQuery`, `commonTextAuthors`, `date:` in common scope) and posts-only conditions (`postsOnlyTextQuery`, `postTextAuthors`, `date:` in `in-body:` scope); `matches_posts_only` checks posts-only conditions.
- **Comments:** when any positive comments-only selector is present (`in-comments:` text, `in-comments: author:`, `in-comments: date:`, `clikes:`, or `cliked-by:`), comment selection uses the comments-only conditions (`commentOnlyCondSQL`) while still evaluating `matches_common` to highlight common-scope text if present in the selected comment. Otherwise, comment selection requires both common-scope and comments-only conditions (`commentCommonCondSQL AND commentOnlyCondSQL`), so negated comment filters like `cat in-comments: -author:alice` narrow common-scope matches.
- **Articles (`title`, `digest`):** evaluated against `commonTextQuery` (plus `commonTextAuthors` and common-scope `date:` on the parent post, excluding `to_delete` articles).

As a result, a post matched via `cat` in the body and `in-comments: author:alice` produces:

- `posts[postId].body`: `[start, end)` ranges for `cat`
- `comments[aliceCommentId]`: `{}` if Alice's comment does not contain `cat` (whole-comment highlight, no text spans), or `{ body: [...] }` if it also contains `cat`; Bob's comment containing `cat` is excluded.

## 4. `tsvector × tsquery` Evaluation and Span Computation

### 4.1. Evaluating `tsvector × tsquery` (`app/support/search/ts-eval.ts`)

Implemented in `app/support/search/ts-eval.ts` (`parseTSVector`, `parseTSQuery`, `evaluateTSQuery`) without external FTS dependencies, matching PostgreSQL's `TS_execute` / `TS_phrase_execute` semantics.

**Inputs:**

- Parsed `TSVector`: `{ lexemes: Map<string, number[]>; byPosition: Map<number, string[]> }` parsed from PostgreSQL's canonical `tsvector::text` (`''`, `\'`, `\\` unescaped; weight letters `A`–`D` stripped; positionless lexemes ignored; positions deduplicated and sorted ascending).
- Parsed `TSQueryNode` AST from PostgreSQL's canonical `tsquery::text` (empty/whitespace returns `null`; malformed syntax throws), with precedence `|` < `&` < `<->`/`<N>` < `!` < primary:
  - `AND` (`&`), `OR` (`|`), `NOT` (`!`)
  - Phrase / distance operators (`<->` = distance `1`, `<N>` = non-negative integer distance `N`)
  - Prefix wildcards and weight suffixes (`:*`, `:A*`, `:*A`, `:AB`)
  - Parenthesized subexpressions

**Semantics (`evalBool` and `evalPhrase`):**

- **Leaf term:** matches exact lexeme in `vector.lexemes`, or all lexemes starting with `node.lexeme` when `prefix` is true.
- **`AND` (`A & B`):** in boolean mode, matches iff both sides match and returns the union of both sides' terms; in phrase mode, intersects matching end positions (or filters excluded positions when one side is `NOT`).
- **`OR` (`A | B`):** evaluates **both** branches (no short-circuit) so all matching alternatives are highlighted.
- **`NOT` (`!A`):** matches iff `A` does not match; returns `[]` (never highlights negated terms).
- **Phrase (`A <N> B`):**
  - Supports negated operands (`A <N> !B` and `!A <N> B`).
  - Pairs runs where `r.start - l.end === N`:
    - `N === 0`: merges same-position atoms without duplicating identical atoms.
    - `N === 1`: concatenates atoms in order (preserving repeated words in a phrase).
    - `N > 1`: resolves intermediate positions `(l.end + 1)..(r.start - 1)` via `=...` lexemes in `byPosition` when all intermediate positions are present; otherwise emits `l` and `r` as separate runs so stop-word gaps never drop a match.
- **Run deduplication (`dedupeRuns`):** after every `term`, `or`, `and`, and `phrase` combination, `evalPhrase` keeps a single run per `(start, end)` position pair, because PostgreSQL's `TS_phrase_execute` works on position sets; without it, `|` alternatives matching the same word multiply the runs at every `<->` step. (The negated-operand branches only filter their operand's already-deduplicated runs.) When several runs share a `(start, end)`, the most specific one wins — each `hashtag`, `mention`, or `uuid` atom counts `1`, a plain `word` atom counts `0` — so `( '#cats' | '=cats' ) <-> '=sleep'` highlights `#cats` regardless of the order of the alternatives; ties keep the first run.
- **Run limit bailout (`MAX_PHRASE_RUNS = 10_000`):** a query node may produce at most 10 000 distinct runs; the first run beyond that throws an internal `PhraseRunLimitError`, which `evaluateTSQuery` catches and turns into `[]`. The bailout aborts the whole evaluation of that text: the entity is still reported as matched, but with no highlight terms at all (never `null`, never a partial term list) — the same value pure negation returns. `evaluateTSQuery(vector, query, maxRuns = MAX_PHRASE_RUNS)` exposes the limit for tests.
- **Ignored details:** positionless `tsvector` lexemes (`'word'` with no `:N,...` position list) are dropped by `parseTSVector`, so they never match and are never highlighted; `tsquery` weight restrictions (`:A`, `:AB`, `:B*`) are parsed but ignored — only the `*` prefix flag changes matching, weights never restrict, reorder, or annotate matches.

**Extracting matched atoms (`extractAtoms`):**

For each matched lexeme at position `pos`:

- Starts with `#` → `{ type: 'hashtag', value: matchedLexeme }`.
- Starts with `@` → `{ type: 'mention', value: matchedLexeme }`.
- Valid UUID (`uuid.validate`) → `{ type: 'uuid', value: matchedLexeme }`.
- Starts with `=` → `{ type: 'word', value: matchedLexeme.slice(1) }`.
- Otherwise (stemmed lexeme) → resolves all `=...` lexemes at `pos` in `vector.byPosition` as `{ type: 'word', value: lex.slice(1) }`, falling back to `{ type: 'word', value: matchedLexeme }` if none exist. This keeps plain-word matches inside `#foo_bar` as `{ type: 'word', value: 'foo' }` rather than `#foobar`.
- Single-atom phrase runs collapse to that `PhraseAtom`; multi-atom runs emit `{ type: 'phrase', parts }`. Output terms are deduplicated by serialized key.

### 4.2. Mapping Extracted Terms to UTF-16 `[start, end)` Spans (`app/support/search/highlight-spans.ts`)

Given an entity's raw text `text` and extracted `ExtractedTerm[]`, `findHighlightSpans`:

1. **Tokenize `text`** with `tokenize(text)` (`app/support/tokenize-text.ts`) to collect `LINK` token ranges `[token.offset, token.offset + token.text.length)`.
2. **Handle `LINK` tokens specially:** for each `LINK` token, precompute `linkToText(token.text)` (via `prettyLink`, decoding `%XX` and punycode) and `extractUUIDs(normalizeText(prettyLink(token.text)))`. If any term matches `linkToText` or a `uuid` term matches the extracted UUID set, emit the **entire link token span** `[token.offset, token.offset + token.text.length]`.
3. **Handle non-link text** with `normalizeWithMap(text)`: iterates `text` by code point, grouping each base code point with all immediately following Unicode Mark code points (`/\p{M}/u`), and runs `normalizeText` (`app/support/search/norm.ts`) per cluster while recording `[clusterStart, clusterEnd)` for every emitted UTF-16 code unit. Non-link regexes (`gu` flags) match against `normalized`, map `[mStart, mEnd)` to `[starts[mStart], ends[mEnd - 1]]`, and discard any span overlapping a `LINK` token:
   - **`word` / `uuid`:** `(?<![\p{L}\p{N}])<escaped>(?![\p{L}\p{N}])`.
   - **`hashtag`:** `(?<![\p{L}\p{N}])#[_-]*<codepoints joined by [_-]*>[_-]*(?![\p{L}\p{N}_-])` (mirroring `toTSVector`'s `.replace(/[_-]/g, '')`).
   - **`mention`:** `(?<![\p{L}\p{N}])<escaped>(?![\p{L}\p{N}-])`.
   - **`phrase`:** joins inner atom patterns with non-greedy `[^\p{L}\p{N}]+?` (so leading `#`/`@` prefixes of subsequent atoms are not consumed by the separator), wrapped in the first atom's left boundary and last atom's right boundary.
4. **Cross-token phrase fallback:** if a `phrase` term produces zero spans across both links and non-link text (e.g., a phrase spanning plain text and a URL), fall back to matching its individual `parts`.
5. **Normalize output spans:** sort ranges ascending by `(start, end)` and merge overlapping or adjacent spans (`next[0] <= prev[1]`).

**Offset invariants:**

- All offsets are **0-based, half-open `[start, end)` ranges in UTF-16 code units** (matching JavaScript `String.prototype.slice`, Kotlin/Java `SpannableString`, Swift `NSRange`/`NSAttributedString`, Dart `String.substring`).
- Ranges never split a UTF-16 surrogate pair (e.g., emoji) or detach combining diacritical marks from their base character.

## 5. Server Execution Flow

### 5.1. `/v2/search` (`app/controllers/api/v2/SearchController.js` & `app/support/DbAdapter/search-highlight.js`)

The main search query (`dbAdapter.search`) returns at most `limit` (default 30, max 120) `postIds` for the current page. `serializeFeed` then loads and serializes those posts, their visible (unfolded) comments, and their linked articles — their raw texts are already in memory.

**Shared search context.** `SearchController` parses the query and resolves its accounts/bans **at most once per request**: it calls `dbAdapter.prepareSearchContext(query, { viewerId })` (in `app/support/DbAdapter/search.js`) before the search calls, then passes the returned context to `dbAdapter.search(query, { viewerId, limit: limit + 1, offset, sort, searchContext })`, `dbAdapter.searchInAccounts(query, { viewerId, searchContext })`, and `dbAdapter.getSearchHighlights(query, { posts, comments, articles }, { viewerId, searchContext })`. The context holds the parsed tokens plus lazily memoized `getAccountsMap()` / `getNotBannedSQLFabric()` lookups (each resolved at most once), is bound to `viewerId`, and must only be reused for calls made with the same viewer. When no `searchContext` is passed (as in `PostsController`), each method calls `prepareSearchContext(query, { viewerId, maxQueryComplexity })` itself. `prepareSearchContext` still throws `INVALID_SEARCH_QUERY` for queries above `maxQueryComplexity`.

When `query && serFeed.posts.length > 0`, `SearchController` calls `dbAdapter.getSearchHighlights(query, { posts, comments, articles }, { viewerId, searchContext })` (implemented in the `searchHighlightTrait` mixin at `app/support/DbAdapter/search-highlight.js`, declared in `app/support/DbAdapter/index.d.ts`, and registered in `app/support/DbAdapter/index.js`) inside a `try / catch`. Highlighting is optional: on any error `SearchController` logs it with `debug` and reports it to Sentry when `sentryDsn` is configured, then responds HTTP 200 with the normal search payload, only without `searchHighlights`.

`getSearchHighlights` itself:

1. **Validate & short-circuit:** reuses the shared `searchContext` (or prepares its own), then runs the same `in-my:` auth check (`assertViewerForInMy`) as `search()`. If no positive post/comment/article highlight condition exists (e.g., post-level filters only or standalone negations), returns `null` without touching the DB: the account and ban lookups come from the lazy `searchContext` getters and are only awaited after this check.
2. **Compile `tsquery` strings** once per request (`common_query`, `posts_only_query`, `comments_only_query`) via a single `SELECT (...)::tsquery::text` (only when positive text terms exist).
3. **Run up to 4 parallel raw-SQL fetches via `Promise.all`** (skipping any branch whose preconditions are false):
   - **Posts:** fetches `(uid, body_tsvector::text, matches_common, matches_posts_only)` for matching serialized `postIds`, evaluates `tsvector × tsquery`, and computes `[start, end)` spans against each serialized `post.body`.
   - **Articles:** when `hasPositiveCommonText` and serialized articles exist, fetches `(uid, title_tsvector::text, digest_tsvector::text)` for matching non-deleting articles and computes spans against `article.title` and `article.digest`.
   - **Visible comments:** when any text query or positive comment-selecting operator applies, queries only the serialized `commentIds` (joining `posts p`) with `not c.to_delete`, `c.hide_type = Comment.VISIBLE`, and `notBannedActionsSQLFabric(viewerId)` (evaluating `clikes:` via a lateral viewer-visible count over `comment_likes` filtered by `notBannedSQLFabric('cl', 'p', true)` and `u.gone_status is null`, and checking `cliked-by:` via per-comment `EXISTS` / `NOT EXISTS` with the same like-visibility filter). Fetches `body_tsvector::text` only when text queries apply to comments; computes spans against `comment.body`, or emits `{}` when matched without text spans. The fetch is capped at `maxComments` matched comments (`maxComments` defaults to `500`, must be a positive integer, and is applied as `order by c.created_at, c.id limit ${maxComments}`; non-matching comments never consume the cap).
   - **Folded comment match counts:** for serialized posts with `omittedComments > 0`, runs a grouped `SELECT c.post_id, count(*)::int as cnt` over matching visible non-deleted non-banned comments excluding `visibleCommentIds` (without reading `c.body`), populating `posts[postId].omittedMatchedComments` when `> 0`.
4. **Accounts (`searchHighlights.users`, deferred):** not yet implemented. Future work can apply `tsvector × tsquery` to `screen_name` / `description` (`to_tsvector_with_exact`) and case-insensitive substring matching to `username` (`toSuffixTSVector`).

### 5.2. Expanding Folded Comments (`GET /v2/posts/:postId`, `app/controllers/api/v2/PostsController.js`)

When a user expands folded comments (`omittedComments > 0`) on a search results page, the client calls the existing `PostsController.show` endpoint with an optional `qs` parameter:

```text
GET /v2/posts/:postId?maxComments=all&qs=<searchQuery>
```

When `qs` is a non-empty string:

- The server calls `dbAdapter.getSearchHighlights(qs, { posts: [data.posts], comments: data.comments, articles: data.articles }, { viewerId: viewer?.id ?? null })` (no `searchContext`, so the call prepares its own).
- The call is wrapped in `try / catch`: errors with `code === 'INVALID_SEARCH_QUERY'` are silently ignored — a prefix shorter than `config.search.minPrefixLength`, a query over `maxQueryComplexity`, and `in-my:` / `me` used by an anonymous viewer all throw this code. Any other (unexpected) error is logged with `debug` and reported to Sentry when `sentryDsn` is configured. In both cases post loading still returns HTTP 200 with the normal post payload, just without `searchHighlights`.
- Otherwise, the response includes the same top-level `searchHighlights` object alongside the normal post response.

When `omittedComments === 0` (client-side folding only), all comments were already serialized in `/v2/search`, so expanding them requires no network request and their highlights are already present.

## 6. API Response Contract

Both `/v2/search` and `/v2/posts/:postId?qs=...` include an optional top-level `searchHighlights` object (omitted when there is no query or nothing to highlight).

```json
{
  "searchHighlights": {
    "posts": {
      "post-uuid-1": {
        "body": [[0, 6], [24, 40]],
        "omittedMatchedComments": 2
      }
    },
    "comments": {
      "comment-uuid-10": {
        "body": [[5, 11]]
      },
      "comment-uuid-42": {}
    },
    "articles": {
      "article-uuid-1": {
        "title": [[10, 20]],
        "digest": [[0, 6]]
      }
    }
  }
}
```

### Type Definition and Semantics (`app/support/search/highlight-spans.ts`)

```ts
export type HighlightRange = [start: number, end: number]; // 0-based, half-open [start, end) in UTF-16 code units

export type SearchHighlights = {
  posts?: Record<
    UUID,
    {
      body?: HighlightRange[];
      omittedMatchedComments?: number;
    }
  >;
  comments?: Record<
    UUID,
    {
      body?: HighlightRange[];
    }
  >;
  articles?: Record<
    UUID,
    {
      title?: HighlightRange[];
      digest?: HighlightRange[];
    }
  >;
};
```

- Each top-level map (`posts`, `comments`, `articles`) is omitted when empty. (`users` is reserved for future account highlighting and is not emitted yet.)
- `searchHighlights.comments` holds at most `maxComments` matched comments per response (default `500`, the oldest ones across all serialized posts by `c.created_at, c.id`); when more visible comments match, only those first `maxComments` are highlighted, while `omittedMatchedComments` counts are not capped.
- Presence of a key in `comments` means the comment matched the search query and should be highlighted as a block. If `body` is present and non-empty, those spans are highlighted inside the comment text; `{}` (no `body`) is emitted whenever a matched comment produces no text spans — either the comment matched a non-text operator (e.g., `author:`, `date:`, `clikes:`, `cliked-by:`), or the text-span computation bailed out (e.g., `MAX_PHRASE_RUNS` exceeded, see §4.1), or the extracted terms could not be located in the raw text.
- `posts[postId].omittedMatchedComments` is present only when `> 0` and gives the count of matched comments currently omitted by server-side folding.
- Every `HighlightRange[]` is sorted ascending, non-overlapping, and valid for UTF-16 indexing into the corresponding serialized string.

## 7. Client-Side Rendering (Planned — `freefeed-react-client`)

### 7.1. State Management

- Redux stores `searchHighlights` in its own slice (replacing `highlightTerms` + client-side `parseQuery`), separate from the shared `posts`/`comments`/`articles`/`users` entity caches so highlights never leak onto non-search views and are not overwritten by non-text entity updates.
- On search pagination (`offset > 0`) and on `SHOW_MORE_COMMENTS` responses from `/v2/posts/:postId?maxComments=all&qs=...`, incoming `searchHighlights` maps are merged into the active slice (and `omittedMatchedComments` is cleared for the expanded post).
- On a new search query or leaving the search page, the slice is reset.
- `porter-stemmer`, `ru-stemmer.js`, and `search-highlighter-lib.js` are removed.

### 7.2. Rendering `[start, end)` Spans in `PieceOfText` and `Linkify`

Do **not** inject sentinel Unicode characters or tags into raw text before `parseText(text)`: doing so breaks `social-text-tokenizer` when a highlight falls inside a `#hashtag` (e.g., searching `кото` matching inside `#кото_кафе`), touches `@mention`/URL boundaries, or crosses `<Spoiler>` / `<br />` element boundaries.

Instead, use the token offsets that `parseText(text)` already produces:

- **`PieceOfText`:**
  - Track the leading trim offset (`trimOffset = text.length - text.trimStart().length`) and shift ranges by `-trimOffset`.
  - In `READMORE_STYLE_COMPACT`, rely on the existing `.text-no-breaks` CSS (`styles/shared/post.scss`) instead of mutating whitespace via `.replace(/\s+/g, ' ')`, so offsets remain intact.
  - When `shortenText` truncates at `cutIndex`, filter/clamp ranges to `[0, cutIndex)`.
- **`Linkify`:**
  - For each token `{ type, offset, text }` returned by `parseText(text)`, intersect the highlight ranges with `[offset, offset + text.length]`:
    - **Plain text, `#hashtags`, `@mentions`, `CODE_INLINE`, `CODE_BLOCK`, `ARROWS`, `SHORT_LINK`, `REDDIT_LINK`, `FOREIGN_MENTION`:** slice `token.text` locally using clamped `[start - offset, end - offset]` and wrap matched slices in `<span className="search-highlight" role="mark">`.
    - **`LINK`, `EMAIL`:** because `displayText` is transformed (`prettyLink`, `trimOrigin`, `prettyEmail`, attachment preview label), if any highlight range intersects `[offset, offset + text.length]`, wrap the entire `displayText` in the highlight span.
- **`ArticleCard` / account cards:** apply `[start, end)` slicing directly to plain strings (`title`, `digest`, `username`, `screenName`) and via `Linkify` for `description`.

### 7.3. Comments and Folded Comments

- `PostComment` looks up `searchHighlights.comments?.[comment.id]`:
  - If present, applies a whole-comment highlight CSS class.
  - If `body` ranges are present, passes them to `Linkify`.
- **Expanding comments:** when `post.omittedComments > 0` on the search page, `SHOW_MORE_COMMENTS` passes the active `qs` query param to `GET /v2/posts/:postId?maxComments=all&qs=...`. Returned highlights merge into Redux so newly loaded comments highlight immediately.
- **Folded match indicator (`ExpandComments`):** total matched comments currently under the fold is:

  ```js
  const localFoldedMatched = post.comments.filter(
    (id) => !visibleCommentIds.includes(id) && Boolean(searchHighlights.comments?.[id]),
  ).length;
  const omittedMatched =
    localFoldedMatched + (post.omittedComments > 0 ? (postHighlights?.omittedMatchedComments ?? 0) : 0);
  ```

  When `omittedMatched > 0`, `ExpandComments` displays an indicator (e.g., `12 more comments (2 matching)`).

### 7.4. Realtime and Local Updates

Because `[start, end)` offsets are tied to the exact text they were computed from:

- **Non-text updates** (`comment_like:new`, `comment_like:remove`, `like:new`, post metadata changes where `body` is unchanged): keep existing highlights untouched.
- **Text mutations** (`prev.body !== next.body` on `REALTIME_POST_UPDATE`, `REALTIME_COMMENT_UPDATE` with `event === 'comment:update'`, `REALTIME_ARTICLE_UPDATE`, or local `UPDATE_POST` / `SAVE_EDITING_COMMENT`): drop the stale highlight entry for that entity so misaligned ranges are never rendered.
- **New realtime comments** (`REALTIME_COMMENT_NEW`, `ADD_COMMENT`): render without search highlights.
