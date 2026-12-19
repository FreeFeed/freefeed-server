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
 * are ignored.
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
 */
export function parseTSQuery(text: string): TSQueryNode | null {
  if (!text.trim()) return null;

  return new TSQueryParser(text).parse();
}

type PhraseRun = { start: number; end: number; atoms: PhraseAtom[] };
type BoolResult = { matched: boolean; terms: ExtractedTerm[] };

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

/** Deduplicates atoms while preserving first-seen order (used for same-position merges). */
function uniqueAtoms(atoms: PhraseAtom[]): PhraseAtom[] {
  return [...new Map(atoms.map((atom) => [JSON.stringify(atom), atom])).values()];
}

/**
 * Evaluates a parsed `tsquery` AST against a parsed `tsvector` using PostgreSQL's
 * boolean (`evalBool`) and positional phrase (`evalPhrase`) semantics.
 *
 * Returns deduplicated matched terms to highlight, `[]` when a query matches via
 * pure negation (e.g. `!'dog'`), or `null` when the document does not match.
 * Unlike short-circuiting boolean checks, `|` evaluates both branches so all
 * matching alternatives are highlighted.
 */
export function evaluateTSQuery(
  vector: TSVector,
  query: TSQueryNode | null,
): ExtractedTerm[] | null {
  if (query === null) return null;

  const matchingLexemes = (node: Extract<TSQueryNode, { type: 'term' }>) =>
    [...vector.lexemes.keys()].filter((lexeme) =>
      node.prefix ? lexeme.startsWith(node.lexeme) : lexeme === node.lexeme,
    );

  // Positional evaluator matching PostgreSQL's TS_phrase_execute: tracks
  // contiguous/gapped `[start, end]` lexeme runs and carries surface atoms.
  const evalPhrase = (node: TSQueryNode): PhraseRun[] => {
    switch (node.type) {
      case 'term':
        return matchingLexemes(node).flatMap((lexeme) =>
          (vector.lexemes.get(lexeme) ?? []).flatMap((pos) =>
            extractAtoms(vector, lexeme, pos).map((atom) => ({
              start: pos,
              end: pos,
              atoms: [atom],
            })),
          ),
        );
      case 'or':
        return [...evalPhrase(node.left), ...evalPhrase(node.right)];
      case 'and': {
        if (node.left.type === 'not' && node.right.type !== 'not') {
          const excluded = evalPhrase(node.left.child);
          return evalPhrase(node.right).filter((r) => !excluded.some((l) => l.end === r.end));
        }

        if (node.right.type === 'not' && node.left.type !== 'not') {
          const excluded = evalPhrase(node.right.child);
          return evalPhrase(node.left).filter((l) => !excluded.some((r) => r.end === l.end));
        }

        const left = evalPhrase(node.left);
        const right = evalPhrase(node.right);
        return left.flatMap((l) =>
          right
            .filter((r) => r.end === l.end)
            .map((r) => ({
              start: Math.min(l.start, r.start),
              end: l.end,
              atoms: uniqueAtoms([...l.atoms, ...r.atoms]),
            })),
        );
      }
      case 'phrase': {
        if (node.right.type === 'not') {
          const excluded = evalPhrase(node.right.child);
          return evalPhrase(node.left)
            .filter((l) => !excluded.some((r) => r.start === l.end + node.distance))
            .map((l) => ({ start: l.start, end: l.end + node.distance, atoms: l.atoms }));
        }

        if (node.left.type === 'not') {
          const excluded = evalPhrase(node.left.child);
          return evalPhrase(node.right)
            .filter((r) => !excluded.some((l) => l.end === r.start - node.distance))
            .map((r) => ({ start: r.start - node.distance, end: r.end, atoms: r.atoms }));
        }

        const left = evalPhrase(node.left);
        const right = evalPhrase(node.right);
        const runs: PhraseRun[] = [];

        for (const l of left) {
          for (const r of right) {
            if (r.start - l.end !== node.distance) continue;

            if (node.distance === 0) {
              runs.push({
                start: l.start,
                end: r.end,
                atoms: uniqueAtoms([...l.atoms, ...r.atoms]),
              });
            } else if (node.distance === 1) {
              runs.push({ start: l.start, end: r.end, atoms: [...l.atoms, ...r.atoms] });
            } else {
              const middle: PhraseAtom[] = [];
              let complete = true;

              for (let pos = l.end + 1; pos < r.start; pos++) {
                const exact = (vector.byPosition.get(pos) ?? []).filter((lexeme) =>
                  lexeme.startsWith('='),
                );

                if (exact.length === 0) {
                  complete = false;
                  break;
                }

                middle.push(
                  ...exact.map((lexeme) => ({ type: 'word' as const, value: lexeme.slice(1) })),
                );
              }

              if (complete) {
                runs.push({
                  start: l.start,
                  end: r.end,
                  atoms: [...l.atoms, ...middle, ...r.atoms],
                });
              } else {
                runs.push(l, r);
              }
            }
          }
        }

        return runs;
      }
      case 'not':
      default:
        return [];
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
        const runs = evalPhrase(node);
        return {
          matched: runs.length > 0,
          terms: runs.map(({ atoms }) =>
            atoms.length === 1 ? atoms[0] : { type: 'phrase', parts: atoms },
          ),
        };
      }
      default:
        return { matched: false, terms: [] };
    }
  };

  const result = evalBool(query);

  if (!result.matched) return null;

  return [...new Map(result.terms.map((term) => [JSON.stringify(term), term])).values()];
}
