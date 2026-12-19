import { escapeRegExp } from 'lodash-es';
import { LINK } from 'social-text-tokenizer';
import { prettyLink } from 'social-text-tokenizer/prettifiers';

import { extractUUIDs } from '../backlinks';
import { tokenize } from '../tokenize-text';
import type { UUID } from '../types';

import { linkToText, normalizeText } from './norm';
import type { ExtractedTerm, PhraseAtom } from './ts-eval';

/** 0-based half-open `[start, end)` range in UTF-16 code units. */
export type HighlightRange = [start: number, end: number];

export type SearchHighlights = {
  posts?: Record<UUID, { body?: HighlightRange[]; omittedMatchedComments?: number }>;
  comments?: Record<UUID, { body?: HighlightRange[] }>;
  articles?: Record<UUID, { title?: HighlightRange[]; digest?: HighlightRange[] }>;
};

type Pattern = { source: string; left: string; right: string };
type LinkInfo = {
  start: number;
  end: number;
  normalized: string;
  uuids: Set<string>;
};

const markRe = /\p{M}/u;
const leftBoundary = '(?<![\\p{L}\\p{N}])';
const wordRightBoundary = '(?![\\p{L}\\p{N}])';

/** Returns the UTF-16 code-unit length (1 or 2) of the code point at `index`. */
function codePointLength(text: string, index: number) {
  const codePoint = text.codePointAt(index) ?? 0;
  return codePoint > 0xffff ? 2 : 1;
}

/**
 * Normalizes `text` with `normalizeText` while recording, for every UTF-16 code
 * unit in `normalized`, the `[starts[i], ends[i])` UTF-16 cluster span in `text`.
 *
 * Each base code point is grouped with its trailing Unicode Mark (`\p{M}`) code
 * points before normalization so surrogate pairs are never split, combining marks
 * stay attached to their base character, and NFD Cyrillic `й` (`\u0438\u0306`) is
 * preserved identically to whole-string `normalizeText`.
 */
export function normalizeWithMap(text: string): {
  normalized: string;
  starts: number[];
  ends: number[];
} {
  let normalized = '';
  const starts: number[] = [];
  const ends: number[] = [];

  for (let clusterStart = 0; clusterStart < text.length;) {
    let clusterEnd = clusterStart + codePointLength(text, clusterStart);

    while (clusterEnd < text.length) {
      const nextCodePoint = text.codePointAt(clusterEnd);

      if (nextCodePoint === undefined) break;

      const next = String.fromCodePoint(nextCodePoint);

      if (!markRe.test(next)) break;

      clusterEnd += codePointLength(text, clusterEnd);
    }

    const chunk = normalizeText(text.slice(clusterStart, clusterEnd));
    normalized += chunk;

    let remaining = chunk.length;

    while (remaining > 0) {
      starts.push(clusterStart);
      ends.push(clusterEnd);
      remaining--;
    }

    clusterStart = clusterEnd;
  }

  return { normalized, starts, ends };
}

/**
 * Builds an unanchored Unicode regex source plus left/right boundary assertions
 * for a single extracted atom (`word`, `hashtag`, `mention`, or `uuid`).
 */
function atomPattern(atom: PhraseAtom): Pattern | null {
  if (atom.type === 'hashtag') {
    const chars = [...atom.value.slice(1)];

    if (chars.length === 0) return null;

    return {
      source: `#[_-]*${chars.map(escapeRegExp).join('[_-]*')}[_-]*`,
      left: leftBoundary,
      right: '(?![\\p{L}\\p{N}_-])',
    };
  }

  return {
    source: escapeRegExp(atom.value),
    left: leftBoundary,
    right: atom.type === 'mention' ? '(?![\\p{L}\\p{N}-])' : wordRightBoundary,
  };
}

/**
 * Builds a regex pattern for an atom or phrase. Phrase parts are joined by a
 * non-greedy non-alphanumeric separator (`[^\p{L}\p{N}]+?`) so leading `#`/`@`
 * prefixes on subsequent atoms are not consumed by the separator.
 */
function termPattern(term: ExtractedTerm): Pattern | null {
  if (term.type !== 'phrase') return atomPattern(term);

  if (term.parts.length === 0) return null;

  const patterns = term.parts.map(atomPattern);

  if (patterns.some((pattern) => pattern === null)) return null;

  const validPatterns = patterns as Pattern[];
  return {
    source: validPatterns.map((pattern) => pattern.source).join('[^\\p{L}\\p{N}]+?'),
    left: validPatterns[0].left,
    right: validPatterns[validPatterns.length - 1].right,
  };
}

/** Compiles a `Pattern` with its left/right boundary assertions and given flags. */
function matches(pattern: Pattern, flags: string) {
  return new RegExp(`${pattern.left}${pattern.source}${pattern.right}`, flags);
}

/**
 * Locates all UTF-16 `[start, end)` spans in `text` matching `terms`, sorted and
 * merged when overlapping or adjacent.
 *
 * `LINK` tokens are matched against `linkToText(url)` and extracted URL UUIDs;
 * any match highlights the entire link token, and non-link regex matches that
 * overlap a link token are discarded. If a phrase produces no spans (e.g. it
 * crosses between plain text and a URL), matching falls back to its individual parts.
 */
export function findHighlightSpans(text: string, terms: ExtractedTerm[]): HighlightRange[] {
  if (!text || terms.length === 0) return [];

  const links: LinkInfo[] = tokenize(text)
    .filter((token) => token.type === LINK)
    .map((token) => ({
      start: token.offset,
      end: token.offset + token.text.length,
      normalized: linkToText(token.text),
      uuids: new Set(
        extractUUIDs(normalizeText(prettyLink(token.text))).map((uuid) => uuid.toLowerCase()),
      ),
    }));
  const { normalized, starts, ends } = normalizeWithMap(text);
  const spans: HighlightRange[] = [];

  const addMatches = (term: ExtractedTerm): number => {
    const pattern = termPattern(term);

    if (!pattern) return 0;

    let count = 0;
    const linkRegex = matches(pattern, 'u');

    for (const link of links) {
      const uuidMatch = term.type === 'uuid' && link.uuids.has(term.value.toLowerCase());

      if (uuidMatch || linkRegex.test(link.normalized)) {
        spans.push([link.start, link.end]);
        count++;
      }
    }

    const regex = matches(pattern, 'gu');

    for (const match of normalized.matchAll(regex)) {
      const matchStart = match.index;

      if (matchStart === undefined) continue;

      const matchEnd = matchStart + match[0].length;
      const start = starts[matchStart];
      const end = ends[matchEnd - 1];

      if (start === undefined || end === undefined) continue;

      if (links.some((link) => start < link.end && end > link.start)) continue;

      spans.push([start, end]);
      count++;
    }

    return count;
  };

  for (const term of terms) {
    const count = addMatches(term);

    if (term.type === 'phrase' && count === 0) {
      for (const part of term.parts) addMatches(part);
    }
  }

  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: HighlightRange[] = [];

  for (const span of spans) {
    const previous = merged[merged.length - 1];

    if (previous && span[0] <= previous[1]) {
      previous[1] = Math.max(previous[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }

  return merged;
}
