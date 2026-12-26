import { validate as uuidValidate } from 'uuid';

export type TSVector = {
  lexemes: Map<string, number[]>;
  byPosition: Map<number, string[]>;
};

export type TSQueryNode =
  | { type: 'term'; lexeme: string; prefix: boolean }
  | { type: 'not'; child: TSQueryNode }
  | { type: 'and'; left: TSQueryNode; right: TSQueryNode }
  | { type: 'or'; left: TSQueryNode; right: TSQueryNode }
  | { type: 'phrase'; left: TSQueryNode; right: TSQueryNode; distance: number };

export type PhraseAtom =
  | { type: 'word'; value: string }
  | { type: 'hashtag'; value: string }
  | { type: 'mention'; value: string }
  | { type: 'uuid'; value: string };

export type ExtractedTerm = PhraseAtom | { type: 'phrase'; parts: PhraseAtom[] };

/**
 * Reads a single-quoted PostgreSQL lexeme literal starting at `start`,
 * unescaping `''`, `\'`, and `\\`, and returns its decoded value and next index.
 */
function readQuoted(text: string, start: number): { value: string; end: number } {
  if (text[start] !== "'") {
    throw new Error('Expected quoted lexeme');
  }

  let value = '';

  for (let i = start + 1; i < text.length; i++) {
    const char = text[i];

    if (char === '\\') {
      const next = text[i + 1];

      if (next === "'" || next === '\\') {
        value += next;
        i++;
      } else {
        value += char;
      }
    } else if (char === "'") {
      if (text[i + 1] === "'") {
        value += "'";
        i++;
      } else {
        return { value, end: i + 1 };
      }
    } else {
      value += char;
    }
  }

  throw new Error('Unterminated quoted lexeme');
}

/**
 * Parses PostgreSQL's canonical `tsvector::text` representation
 * (e.g. `'cat':1,4A '=cats':1`) into forward (`lexemes`) and reverse (`byPosition`)
 * position indexes. Weight letters (A-D) are stripped and positionless lexemes
 * are ignored: FreeFeed's search indexing never assigns weights and always
 * indexes positions, so this subset is intentional.
 */
export function parseTSVector(text: string): TSVector {
  const lexemes = new Map<string, number[]>();
  const byPosition = new Map<number, string[]>();
  let i = 0;

  while (i < text.length) {
    while (/\s/.test(text[i] ?? '') && i < text.length) i++;

    if (i >= text.length) break;

    const parsed = readQuoted(text, i);
    i = parsed.end;
    const positions = new Set<number>();

    if (text[i] === ':') {
      i++;

      while (i < text.length && !/\s/.test(text[i])) {
        const match = /^(\d+)[A-Da-d]?/.exec(text.slice(i));

        if (!match) {
          while (i < text.length && !/\s/.test(text[i])) i++;

          break;
        }

        positions.add(Number(match[1]));
        i += match[0].length;

        if (text[i] === ',') {
          i++;
        } else if (i < text.length && !/\s/.test(text[i])) {
          while (i < text.length && !/\s/.test(text[i])) i++;

          break;
        }
      }
    }

    if (positions.size === 0) continue;

    const sortedPositions = [...positions].sort((a, b) => a - b);
    const existing = lexemes.get(parsed.value) ?? [];
    const combinedPositions = [...new Set([...existing, ...sortedPositions])].sort((a, b) => a - b);
    lexemes.set(parsed.value, combinedPositions);

    for (const position of sortedPositions) {
      const entries = byPosition.get(position) ?? [];

      if (!entries.includes(parsed.value)) entries.push(parsed.value);

      byPosition.set(position, entries);
    }
  }

  return { lexemes, byPosition };
}

/**
 * Recursive-descent parser for PostgreSQL's canonical `tsquery::text`.
 * Precedence (lowest to highest): `|` < `&` < `<->`/`<N>` < `!` < primary.
 */
class TSQueryParser {
  private readonly text: string;
  private index = 0;

  constructor(text: string) {
    this.text = text;
  }

  parse(): TSQueryNode {
    const result = this.parseOr();
    this.skipWhitespace();

    if (this.index !== this.text.length) throw new Error('Unexpected trailing tsquery token');

    return result;
  }

  private skipWhitespace() {
    while (/\s/.test(this.text[this.index] ?? '') && this.index < this.text.length) this.index++;
  }

  private take(value: string): boolean {
    this.skipWhitespace();

    if (!this.text.startsWith(value, this.index)) return false;

    this.index += value.length;
    return true;
  }

  private parseOr(): TSQueryNode {
    let node = this.parseAnd();

    while (this.take('|')) node = { type: 'or', left: node, right: this.parseAnd() };

    return node;
  }

  private parseAnd(): TSQueryNode {
    let node = this.parsePhrase();

    while (this.take('&')) node = { type: 'and', left: node, right: this.parsePhrase() };

    return node;
  }

  private parsePhrase(): TSQueryNode {
    let node = this.parseUnary();

    for (;;) {
      this.skipWhitespace();
      const remainder = this.text.slice(this.index);
      const match = /^<(-|\d+)>/.exec(remainder);

      if (!match) {
        if (remainder.startsWith('<')) throw new Error('Invalid tsquery phrase operator');

        return node;
      }

      this.index += match[0].length;
      node = {
        type: 'phrase',
        left: node,
        right: this.parseUnary(),
        distance: match[1] === '-' ? 1 : Number(match[1]),
      };
    }
  }

  private parseUnary(): TSQueryNode {
    if (this.take('!')) return { type: 'not', child: this.parseUnary() };

    return this.parsePrimary();
  }

  private parsePrimary(): TSQueryNode {
    this.skipWhitespace();

    if (this.take('(')) {
      this.skipWhitespace();

      if (this.text[this.index] === ')') throw new Error('Empty tsquery parentheses');

      const node = this.parseOr();

      if (!this.take(')')) throw new Error('Missing closing tsquery parenthesis');

      return node;
    }

    if (this.text[this.index] !== "'") throw new Error('Expected tsquery lexeme');

    const parsed = readQuoted(this.text, this.index);
    this.index = parsed.end;
    let prefix = false;

    if (this.text[this.index] === ':') {
      const suffix = /^:([A-Da-d*]+)/.exec(this.text.slice(this.index));

      if (!suffix) throw new Error('Invalid tsquery weight suffix');

      prefix = suffix[1].includes('*');
      this.index += suffix[0].length;
    }

    return { type: 'term', lexeme: parsed.value, prefix };
  }
}

/**
 * Parses PostgreSQL's canonical `tsquery::text` into an AST.
 * Returns `null` for empty/whitespace-only queries; throws on malformed syntax.
 *
 * Weight restrictions (`:A`, `:AB`, ...) are accepted and intentionally ignored,
 * keeping only the `*` prefix flag: FreeFeed's search indexing never assigns
 * tsvector weights, so weight filtering is unsupported. Positionless lexemes
 * are likewise not produced by the indexing.
 */
export function parseTSQuery(text: string): TSQueryNode | null {
  if (!text.trim()) return null;

  return new TSQueryParser(text).parse();
}

/** Highlightable atoms matched at one lexeme position. */
type PhraseAtomGroup = { pos: number; atoms: PhraseAtom[] };

/**
 * A positional match run. `start`/`end` follow PostgreSQL's
 * `TS_phrase_execute`: `end` is the match position and `end - start` is the
 * match width (0 for a single lexeme, the sum of phrase distances otherwise).
 * `groups` keeps highlightable surface atoms at their real lexeme positions,
 * which are not shifted when the run is aligned to a wider operand.
 */
type PhraseRun = { start: number; end: number; groups: PhraseAtomGroup[] };

/**
 * Positional result of a tsquery subtree, mirroring PostgreSQL's
 * `ExecPhraseData`. With `negate === false` the subtree matches exactly at
 * the `runs` ends. With `negate === true` it matches at every end except
 * `excluded`, while `runs` still carries atoms for positions that matched
 * positively (e.g. the `'fish'` branch of `!'dog' | 'fish'`).
 */
type PhraseResult = {
  width: number;
  negate: boolean;
  excluded: number[];
  runs: PhraseRun[];
};

type BoolResult = { matched: boolean; terms: ExtractedTerm[] };

/** Hard cap on distinct phrase runs per query node; beyond it nothing is highlighted. */
const MAX_PHRASE_RUNS = 10_000;

class PhraseRunLimitError extends Error {}

/**
 * Maps a matched `tsvector` lexeme at `pos` back to highlightable surface atom(s).
 * Stemmed lexemes resolve via `=...` exact-form entries indexed at the same
 * position by `to_tsvector_with_exact`, falling back to the lexeme itself.
 */
function extractAtoms(vector: TSVector, matchedLexeme: string, pos: number): PhraseAtom[] {
  if (matchedLexeme.startsWith('#')) return [{ type: 'hashtag', value: matchedLexeme }];

  if (matchedLexeme.startsWith('@')) return [{ type: 'mention', value: matchedLexeme }];

  if (uuidValidate(matchedLexeme)) return [{ type: 'uuid', value: matchedLexeme }];

  if (matchedLexeme.startsWith('=')) return [{ type: 'word', value: matchedLexeme.slice(1) }];

  const exactWords = (vector.byPosition.get(pos) ?? [])
    .filter((lexeme) => lexeme.startsWith('='))
    .map((lexeme) => ({ type: 'word' as const, value: lexeme.slice(1) }));
  return exactWords.length ? exactWords : [{ type: 'word', value: matchedLexeme }];
}

/**
 * Merges atom groups from several runs by lexeme position, preserving position
 * order. Atoms are deduplicated only within a shared position, so a word
 * repeated at different positions of a phrase is kept.
 */
function mergeGroups(...sources: PhraseAtomGroup[][]): PhraseAtomGroup[] {
  const byPos = new Map<number, PhraseAtom[]>();

  for (const groups of sources) {
    for (const { pos, atoms } of groups) {
      const existing = byPos.get(pos);

      if (existing) existing.push(...atoms);
      else byPos.set(pos, [...atoms]);
    }
  }

  return [...byPos.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pos, atoms]) => ({
      pos,
      atoms: [...new Map(atoms.map((atom) => [JSON.stringify(atom), atom])).values()],
    }));
}

/** Number of atoms more specific than a plain word (hashtag, mention, UUID). */
function specificity({ groups }: PhraseRun): number {
  let count = 0;

  for (const { atoms } of groups) {
    for (const atom of atoms) {
      if (atom.type !== 'word') count++;
    }
  }

  return count;
}

/**
 * Merges runs sharing the same aligned `(start, end)` interval, preserving the
 * atom groups of all of them. Negated operands can carry positive runs from
 * different branches at the same end (e.g. both sides of
 * `(!'dog' | 'cat') <-> (!'bird' | 'fish')`), and deduplicating them would
 * otherwise drop one branch's atoms.
 */
function mergeRunsByEnd(runs: PhraseRun[]): PhraseRun[] {
  const byKey = new Map<string, PhraseRun[]>();

  for (const run of runs) {
    const key = `${run.start}:${run.end}`;
    const existing = byKey.get(key);

    if (existing) existing.push(run);
    else byKey.set(key, [run]);
  }

  return [...byKey.values()].map((sameKey) =>
    sameKey.length === 1
      ? sameKey[0]
      : {
          start: sameKey[0].start,
          end: sameKey[0].end,
          groups: mergeGroups(...sameKey.map((run) => run.groups)),
        },
  );
}

/**
 * Keeps one run for every `(start, end)` pair, as PostgreSQL's
 * `TS_phrase_execute` works on position sets. Without this, alternatives that
 * match the same word double the runs at every `<->` step. The most specific
 * run wins, so `#tag` and `@user` highlighting doesn't depend on the order of
 * alternatives; ties keep the first run.
 */
function dedupeRuns(runs: Iterable<PhraseRun>, maxRuns: number): PhraseRun[] {
  const unique = new Map<string, PhraseRun>();

  for (const run of runs) {
    const key = `${run.start}:${run.end}`;

    const existing = unique.get(key);

    if (existing) {
      if (specificity(run) > specificity(existing)) unique.set(key, run);

      continue;
    }

    if (unique.size >= maxRuns) throw new PhraseRunLimitError();

    unique.set(key, run);
  }

  return [...unique.values()];
}

/**
 * Shifts match positions (run ends and excluded ends) by `offset` and re-bases
 * runs to the given match `width`, mirroring PostgreSQL's `TS_phrase_execute`
 * alignment of operands with different widths. Atom positions are left
 * untouched because they point at real lexemes in the document.
 */
function alignResult(result: PhraseResult, offset: number, width: number): PhraseResult {
  return {
    width,
    negate: result.negate,
    excluded: result.excluded.map((end) => end + offset),
    runs: result.runs.map((run) => {
      const end = run.end + offset;
      return { start: end - width, end, groups: run.groups };
    }),
  };
}

/**
 * Converts a match run into highlightable terms, emitting each disconnected
 * positional fragment separately: consecutive lexeme positions become one
 * phrase, while gaps (stop words, unindexed positions) split fragments.
 */
function runToTerms({ groups }: PhraseRun): ExtractedTerm[] {
  const fragments: PhraseAtom[][] = [];
  let previousPos: number | undefined;

  for (const { pos, atoms } of groups) {
    if (previousPos !== undefined && pos === previousPos + 1) {
      fragments[fragments.length - 1].push(...atoms);
    } else {
      fragments.push([...atoms]);
    }

    previousPos = pos;
  }

  return fragments.map((atoms) =>
    atoms.length === 1 ? atoms[0] : { type: 'phrase', parts: atoms },
  );
}

/**
 * Evaluates a parsed `tsquery` AST against a parsed `tsvector` using PostgreSQL's
 * boolean (`evalBool`) and positional phrase (`evalPhrase`) semantics.
 *
 * Returns deduplicated matched terms to highlight, `[]` when a query matches via
 * pure negation (e.g. `!'dog'`), or `null` when the document does not match.
 * Unlike short-circuiting boolean checks, `|` evaluates both branches so all
 * matching alternatives are highlighted.
 *
 * If a phrase produces more than `maxRuns` distinct runs, evaluation stops and
 * `[]` (no highlights) is returned.
 */
export function evaluateTSQuery(
  vector: TSVector,
  query: TSQueryNode | null,
  maxRuns = MAX_PHRASE_RUNS,
): ExtractedTerm[] | null {
  if (query === null) return null;

  const matchingLexemes = (node: Extract<TSQueryNode, { type: 'term' }>) =>
    [...vector.lexemes.keys()].filter((lexeme) =>
      node.prefix ? lexeme.startsWith(node.lexeme) : lexeme === node.lexeme,
    );

  function* termRuns(node: Extract<TSQueryNode, { type: 'term' }>): Generator<PhraseRun> {
    for (const lexeme of matchingLexemes(node)) {
      for (const pos of vector.lexemes.get(lexeme) ?? []) {
        for (const atom of extractAtoms(vector, lexeme, pos)) {
          yield { start: pos, end: pos, groups: [{ pos, atoms: [atom] }] };
        }
      }
    }
  }

  const noMatch: PhraseResult = { width: 0, negate: false, excluded: [], runs: [] };

  const isMatched = (result: PhraseResult) => result.negate || result.runs.length > 0;

  /** Builds a positive result from runs whose ends are match positions. */
  const positiveResult = (width: number, runs: PhraseRun[]): PhraseResult => ({
    width,
    negate: false,
    excluded: [],
    runs: dedupeRuns(
      runs.map((run) => ({ start: run.end - width, end: run.end, groups: run.groups })),
      maxRuns,
    ).sort((a, b) => a.end - b.end),
  });

  /** Builds a negated result: matches everywhere except `excluded` ends. */
  const negatedResult = (
    width: number,
    excluded: Iterable<number>,
    runs: PhraseRun[],
  ): PhraseResult => {
    const uniqueExcluded = [...new Set(excluded)].sort((a, b) => a - b);
    const excludedSet = new Set(uniqueExcluded);

    return {
      width,
      negate: true,
      excluded: uniqueExcluded,
      runs: dedupeRuns(
        mergeRunsByEnd(runs.filter((run) => !excludedSet.has(run.end))).map((run) => ({
          start: run.end - width,
          end: run.end,
          groups: run.groups,
        })),
        maxRuns,
      ).sort((a, b) => a.end - b.end),
    };
  };

  /**
   * Combines two matched operands that must both match at the same end
   * position (`&` and `<d>` after alignment), following PostgreSQL's
   * `TS_phrase_output` rules.
   */
  const combineAndLike = (
    left: PhraseResult,
    right: PhraseResult,
    width: number,
    extraGroups?: (leftRun?: PhraseRun, rightRun?: PhraseRun) => PhraseAtomGroup[],
  ): PhraseResult => {
    const allRuns = [...left.runs, ...right.runs];

    if (left.negate && right.negate) {
      // !L & !R: treat as !(L | R)
      return negatedResult(width, [...left.excluded, ...right.excluded], allRuns);
    }

    const leftByEnd = new Map(left.runs.map((run) => [run.end, run]));
    const rightByEnd = new Map(right.runs.map((run) => [run.end, run]));
    const ends: number[] = [];

    if (!left.negate && !right.negate) {
      // L & R: ends present in both operands
      for (const run of left.runs) {
        if (rightByEnd.has(run.end)) ends.push(run.end);
      }
    } else if (left.negate) {
      // !L & R: ends present in R but excluded by L
      const excluded = new Set(left.excluded);

      for (const run of right.runs) {
        if (!excluded.has(run.end)) ends.push(run.end);
      }
    } else {
      // L & !R: ends present in L but excluded by R
      const excluded = new Set(right.excluded);

      for (const run of left.runs) {
        if (!excluded.has(run.end)) ends.push(run.end);
      }
    }

    return positiveResult(
      width,
      ends.map((end) => {
        const leftRun = leftByEnd.get(end);
        const rightRun = rightByEnd.get(end);

        return {
          start: end - width,
          end,
          groups: mergeGroups(
            leftRun?.groups ?? [],
            rightRun?.groups ?? [],
            extraGroups?.(leftRun, rightRun) ?? [],
          ),
        };
      }),
    );
  };

  /**
   * Combines two matched operands with `|`, following PostgreSQL's
   * `TS_phrase_output` rules. A negated alternative keeps the result negated
   * and preserves atoms of positions that matched positively.
   */
  const combineOr = (left: PhraseResult, right: PhraseResult, width: number): PhraseResult => {
    const allRuns = [...left.runs, ...right.runs];

    if (!left.negate && !right.negate) return positiveResult(width, allRuns);

    if (left.negate && right.negate) {
      // !L | !R: treat as !(L & R)
      const rightExcluded = new Set(right.excluded);

      return negatedResult(
        width,
        left.excluded.filter((end) => rightExcluded.has(end)),
        allRuns,
      );
    }

    if (left.negate) {
      // !L | R: treat as !(L & !R)
      const rightEnds = new Set(right.runs.map((run) => run.end));

      return negatedResult(
        width,
        left.excluded.filter((end) => !rightEnds.has(end)),
        allRuns,
      );
    }

    // L | !R: treat as !(!L & R)
    const leftEnds = new Set(left.runs.map((run) => run.end));

    return negatedResult(
      width,
      right.excluded.filter((end) => !leftEnds.has(end)),
      allRuns,
    );
  };

  // Positional evaluator matching PostgreSQL's TS_phrase_execute: tracks
  // `[start, end]` match intervals, match widths, negation, and surface atoms.
  const evalPhrase = (node: TSQueryNode): PhraseResult => {
    switch (node.type) {
      case 'term':
        return positiveResult(0, [...termRuns(node)]);
      case 'not': {
        const child = evalPhrase(node.child);

        if (!child.negate) {
          // Complement a positive child; a missing child matches everywhere.
          return negatedResult(
            isMatched(child) ? child.width : 0,
            child.runs.map((run) => run.end),
            [],
          );
        }

        // A negated child always matched; its excluded ends become matches.
        return positiveResult(
          child.width,
          child.excluded.map((end) => ({ start: end - child.width, end, groups: [] })),
        );
      }
      case 'or': {
        const left = evalPhrase(node.left);
        const right = evalPhrase(node.right);
        const leftMatched = isMatched(left);
        const rightMatched = isMatched(right);

        if (!leftMatched && !rightMatched) return noMatch;

        if (!leftMatched) return right;

        if (!rightMatched) return left;

        const width = Math.max(left.width, right.width);

        return combineOr(
          alignResult(left, width - left.width, width),
          alignResult(right, width - right.width, width),
          width,
        );
      }
      case 'and': {
        const left = evalPhrase(node.left);
        const right = evalPhrase(node.right);

        if (!isMatched(left) || !isMatched(right)) return noMatch;

        const width = Math.max(left.width, right.width);

        return combineAndLike(
          alignResult(left, width - left.width, width),
          alignResult(right, width - right.width, width),
          width,
        );
      }
      case 'phrase': {
        const left = evalPhrase(node.left);
        const right = evalPhrase(node.right);

        if (!isMatched(left) || !isMatched(right)) return noMatch;

        const width = node.distance + left.width + right.width;
        const leftOffset = node.distance + right.width;
        // Positions strictly between a positive left end and a positive right
        // start are highlighted when they carry exact words.
        const extraGroups =
          node.distance > 1
            ? (leftRun?: PhraseRun, rightRun?: PhraseRun) => {
                if (!leftRun || !rightRun) return [];

                const leftEnd = leftRun.end - leftOffset;
                const groups: PhraseAtomGroup[] = [];

                for (let pos = leftEnd + 1; pos < leftEnd + node.distance; pos++) {
                  const exact = (vector.byPosition.get(pos) ?? []).filter((lexeme) =>
                    lexeme.startsWith('='),
                  );

                  if (exact.length > 0) {
                    groups.push({
                      pos,
                      atoms: exact.map((lexeme) => ({
                        type: 'word' as const,
                        value: lexeme.slice(1),
                      })),
                    });
                  }
                }

                return groups;
              }
            : undefined;

        return combineAndLike(
          alignResult(left, leftOffset, width),
          alignResult(right, 0, width),
          width,
          extraGroups,
        );
      }
      default:
        return noMatch;
    }
  };

  // Boolean evaluator matching PostgreSQL's TS_execute without short-circuiting `|`.
  const evalBool = (node: TSQueryNode): BoolResult => {
    switch (node.type) {
      case 'term': {
        const lexemes = matchingLexemes(node);
        const terms = lexemes.flatMap((lexeme) =>
          (vector.lexemes.get(lexeme) ?? []).flatMap((pos) => extractAtoms(vector, lexeme, pos)),
        );
        return {
          matched: lexemes.some((lexeme) => (vector.lexemes.get(lexeme) ?? []).length > 0),
          terms,
        };
      }
      case 'and': {
        const left = evalBool(node.left);
        const right = evalBool(node.right);
        return { matched: left.matched && right.matched, terms: [...left.terms, ...right.terms] };
      }
      case 'or': {
        const left = evalBool(node.left);
        const right = evalBool(node.right);
        return {
          matched: left.matched || right.matched,
          terms: [...(left.matched ? left.terms : []), ...(right.matched ? right.terms : [])],
        };
      }
      case 'not':
        return { matched: !evalBool(node.child).matched, terms: [] };
      case 'phrase': {
        const result = evalPhrase(node);
        return {
          matched: isMatched(result),
          terms: result.runs.flatMap(runToTerms),
        };
      }
      default:
        return { matched: false, terms: [] };
    }
  };

  let result: BoolResult;

  try {
    result = evalBool(query);
  } catch (err) {
    if (err instanceof PhraseRunLimitError) return [];

    throw err;
  }

  if (!result.matched) return null;

  return [...new Map(result.terms.map((term) => [JSON.stringify(term), term])).values()];
}
