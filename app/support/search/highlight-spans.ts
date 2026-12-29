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

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const leftBoundary = '(?<![\\p{L}\\p{N}])';
const wordRightBoundary = '(?![\\p{L}\\p{N}])';

/** Returns the UTF-16 code-unit length (1 or 2) of the code point at `index`. */
function codePointLength(text: string, index: number) {
  const codePoint = text.codePointAt(index) ?? 0;
  return codePoint > 0xffff ? 2 : 1;
}

/**
 * Normalizes `text` with whole-string `normalizeText` while recording, for every
 * UTF-16 code unit in `normalized`, the `[starts[i], ends[i])` UTF-16 span of the
 * raw grapheme cluster it came from.
 *
 * Whole-string normalization is required for context-sensitive mappings such as
 * Greek final sigma (`ΟΣ` → `ος`) and Hangul Jamo composition. Per-cluster
 * normalization only determines how many normalized code units each grapheme
 * cluster contributes, so the returned `normalized` string is always
 * `normalizeText(text)`.
 */
export function normalizeWithMap(text: string): {
  normalized: string;
  starts: number[];
  ends: number[];
} {
  const normalized = normalizeText(text);
  const starts: number[] = [];
  const ends: number[] = [];
  let localLength = 0;

  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    const chunk = normalizeText(segment);
    const clusterEnd = index + segment.length;
    localLength += chunk.length;
    let remaining = chunk.length;

    while (remaining > 0) {
      starts.push(index);
      ends.push(clusterEnd);
      remaining--;
    }
  }

  if (localLength === normalized.length) {
    return { normalized, starts, ends };
  }

  // Whole-string normalization merged characters across cluster boundaries (for
  // example, compatibility Hangul Jamo composing with the next Jamo). Align the
  // normalized string back to the per-cluster chunks by comparing decomposed
  // forms, since a precomposed cluster may combine with a later Jamo cluster.
  starts.length = 0;
  ends.length = 0;

  const localChars: string[] = [];
  const localStarts: number[] = [];
  const localEnds: number[] = [];

  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    const decomposed = normalizeText(segment).normalize('NFD');
    const clusterEnd = index + segment.length;

    for (const char of decomposed.split('')) {
      localChars.push(char);
      localStarts.push(index);
      localEnds.push(clusterEnd);
    }
  }

  let localIndex = 0;
  let normIndex = 0;

  while (normIndex < normalized.length) {
    const normChar = normalized[normIndex];
    let start: number | undefined;
    let end: number | undefined;

    if (localIndex < localChars.length) {
      const decomposed = normChar.normalize('NFD');
      let matched = decomposed.length > 0;

      for (let i = 0; i < decomposed.length; i++) {
        const localChar = localChars[localIndex + i];
        const normDecomposedChar = decomposed[i];

        if (
          localChar === undefined ||
          !(
            localChar === normDecomposedChar ||
            (localChar === 'σ' && normDecomposedChar === 'ς') ||
            (localChar === 'ς' && normDecomposedChar === 'σ')
          )
        ) {
          matched = false;
          break;
        }
      }

      if (matched) {
        start = localStarts[localIndex];
        end = localEnds[localIndex + decomposed.length - 1];
        localIndex += decomposed.length;
      } else {
        start = localStarts[localIndex];
        end = localEnds[localIndex];
        localIndex++;
      }
    }

    if (start === undefined || end === undefined) {
      const previous = starts.length - 1;
      start = previous >= 0 ? starts[previous] : 0;
      end = previous >= 0 ? ends[previous] : text.length;
    }

    starts.push(start);
    ends.push(end);
    normIndex++;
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
  const lastIndex = validPatterns.length - 1;
  return {
    source: validPatterns
      .map((pattern, index) =>
        index === lastIndex ? pattern.source : `${pattern.source}${pattern.right}`,
      )
      .join('[^\\p{L}\\p{N}]+?'),
    left: validPatterns[0].left,
    right: validPatterns[lastIndex].right,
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

  const { normalized, starts, ends } = normalizeWithMap(text);
  const links: LinkInfo[] = [];

  for (const token of tokenize(normalized)) {
    if (token.type !== LINK) continue;

    const start = starts[token.offset];
    const end = ends[token.offset + token.text.length - 1];

    if (start === undefined || end === undefined) continue;

    links.push({
      start,
      end,
      normalized: linkToText(token.text),
      uuids: new Set(
        extractUUIDs(normalizeText(prettyLink(token.text))).map((uuid) => uuid.toLowerCase()),
      ),
    });
  }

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
    const overlapping = term.type === 'phrase';
    let linkIdx = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(normalized)) !== null) {
      const matchStart = match.index;
      const matchEnd = matchStart + match[0].length;

      if (matchEnd > matchStart) {
        const start = starts[matchStart];
        const end = ends[matchEnd - 1];

        if (start !== undefined && end !== undefined) {
          while (linkIdx < links.length && links[linkIdx].end <= start) linkIdx++;

          const link = links[linkIdx];

          if (!link || link.start >= end) {
            spans.push([start, end]);
            count++;
          }
        }
      }

      if (overlapping || matchEnd === matchStart) {
        regex.lastIndex = matchStart + codePointLength(normalized, matchStart);
      }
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
