import expect from 'unexpected';

import {
  evaluateTSQuery,
  parseTSQuery,
  parseTSVector,
} from '../../../../app/support/search/ts-eval';

describe('search:parseTSVector', () => {
  it('sorts and deduplicates positions while ignoring weights', () => {
    const vector = parseTSVector("'cat':3A,1B,3D,2C 'dog':4D,2A 'cat':2B");

    expect(vector.lexemes.get('cat'), 'to equal', [1, 2, 3]);
    expect(vector.lexemes.get('dog'), 'to equal', [2, 4]);
    expect(vector.byPosition.get(2), 'to equal', ['cat', 'dog']);
    expect(vector.byPosition.get(3), 'to equal', ['cat']);
  });

  it('unescapes quotes and backslashes, including a backslash before a closing quote', () => {
    const vector = parseTSVector("'can''t':1 'say\\'s':2 'slash\\\\':3 'end\\\\\\'':4");

    expect([...vector.lexemes.keys()], 'to equal', ["can't", "say's", 'slash\\', "end\\'"]);
  });

  it('ignores positionless lexemes and returns empty maps for empty input', () => {
    const positionless = parseTSVector("'no-position' 'also-none':");
    expect(positionless.lexemes.size, 'to equal', 0);
    expect(positionless.byPosition.size, 'to equal', 0);

    for (const text of ['', ' \t\n ']) {
      const vector = parseTSVector(text);
      expect(vector.lexemes.size, 'to equal', 0);
      expect(vector.byPosition.size, 'to equal', 0);
    }
  });
});

describe('search:parseTSQuery', () => {
  const term = (lexeme: string, prefix = false) => ({ type: 'term', lexeme, prefix });
  const binary = (
    type: 'and' | 'or' | 'phrase',
    left: unknown,
    right: unknown,
    distance?: number,
  ) => (type === 'phrase' ? { type, left, right, distance } : { type, left, right });

  it('parses boolean, phrase, prefix, weight, and parenthesis operators', () => {
    const cases: [string, unknown][] = [
      ["'a' & 'b'", binary('and', term('a'), term('b'))],
      ["'a' | 'b'", binary('or', term('a'), term('b'))],
      ["!'a'", { type: 'not', child: term('a') }],
      ["'a' <-> 'b'", binary('phrase', term('a'), term('b'), 1)],
      ["'a' <0> 'b'", binary('phrase', term('a'), term('b'), 0)],
      ["'a' <2> 'b'", binary('phrase', term('a'), term('b'), 2)],
      ["'a':*", term('a', true)],
      ["'a':A*", term('a', true)],
      ["'a':*A", term('a', true)],
      ["'a':AB", term('a')],
      ["('a' | 'b') & 'c'", binary('and', binary('or', term('a'), term('b')), term('c'))],
    ];

    for (const [text, expected] of cases) expect(parseTSQuery(text), 'to equal', expected);
  });

  it('uses PostgreSQL precedence and left associativity', () => {
    expect(
      parseTSQuery("'a' | 'b' & 'c'"),
      'to equal',
      binary('or', term('a'), binary('and', term('b'), term('c'))),
    );
    expect(
      parseTSQuery("'a' & 'b' <-> 'c'"),
      'to equal',
      binary('and', term('a'), binary('phrase', term('b'), term('c'), 1)),
    );
    expect(
      parseTSQuery("'a' <2> 'b' <-> 'c'"),
      'to equal',
      binary('phrase', binary('phrase', term('a'), term('b'), 2), term('c'), 1),
    );
    expect(
      parseTSQuery("'a' | 'b' | 'c'"),
      'to equal',
      binary('or', binary('or', term('a'), term('b')), term('c')),
    );
    expect(parseTSQuery("!!'a'"), 'to equal', {
      type: 'not',
      child: { type: 'not', child: term('a') },
    });
  });

  it('unescapes quotes and backslashes in lexemes', () => {
    expect(parseTSQuery("'can''t'"), 'to equal', term("can't"));
    expect(parseTSQuery("'say\\'s'"), 'to equal', term("say's"));
    expect(parseTSQuery("'slash\\\\'"), 'to equal', term('slash\\'));
    expect(parseTSQuery("'end\\\\\\''"), 'to equal', term("end\\'"));
  });

  it('returns null for empty input and throws on malformed syntax', () => {
    for (const text of ['', ' \t\n ']) expect(parseTSQuery(text), 'to be null');

    for (const text of ["'unterminated", '()', "('a'", "'a' 'b'", "'a' <x> 'b'"]) {
      expect(() => parseTSQuery(text), 'to throw');
    }
  });
});

describe('search:evaluateTSQuery', () => {
  const parse = (query: string) => parseTSQuery(query);

  it('resolves stemmed terms to exact lexemes at the same position and falls back when absent', () => {
    expect(evaluateTSQuery(parseTSVector("'run':1 '=running':1"), parse("'run'")), 'to equal', [
      { type: 'word', value: 'running' },
    ]);
    expect(evaluateTSQuery(parseTSVector("'run':1"), parse("'run'")), 'to equal', [
      { type: 'word', value: 'run' },
    ]);
  });

  it('keeps every word in exact and repeated phrases in order', () => {
    expect(
      evaluateTSQuery(parseTSVector("'foo':1 '=foo':1 'bar':2 '=bar':2"), parse("'foo' <-> 'bar'")),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'foo' },
            { type: 'word', value: 'bar' },
          ],
        },
      ],
    );
    expect(
      evaluateTSQuery(
        parseTSVector("'foo':1 '=foo':1 'bar':2 '=bar':2 'foo':3 '=foo':3"),
        parse("'foo' <-> 'bar' <-> 'foo'"),
      ),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'foo' },
            { type: 'word', value: 'bar' },
            { type: 'word', value: 'foo' },
          ],
        },
      ],
    );
  });

  it('resolves intermediate phrase positions and keeps separate terms across stop words', () => {
    expect(
      evaluateTSQuery(
        parseTSVector("'first':1 '=first':1 'middle':2 '=middle':2 'last':3 '=last':3"),
        parse("'first' <2> 'last'"),
      ),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'first' },
            { type: 'word', value: 'middle' },
            { type: 'word', value: 'last' },
          ],
        },
      ],
    );
    expect(
      evaluateTSQuery(
        parseTSVector("'first':1 '=first':1 'last':3 '=last':3"),
        parse("'first' <2> 'last'"),
      ),
      'to equal',
      [
        { type: 'word', value: 'first' },
        { type: 'word', value: 'last' },
      ],
    );
  });

  it('combines zero-distance terms at one position without duplicate atoms', () => {
    expect(
      evaluateTSQuery(
        parseTSVector("'foo':1 '=foo':1 'bar':1 '=bar':1"),
        parse("'=foo' <0> '=bar'"),
      ),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'foo' },
            { type: 'word', value: 'bar' },
          ],
        },
      ],
    );
    expect(
      evaluateTSQuery(parseTSVector("'foo':1 '=foo':1"), parse("'=foo' <0> '=foo'")),
      'to equal',
      [{ type: 'word', value: 'foo' }],
    );
  });

  it('returns all matched OR branches and only the matched branch', () => {
    const vector = parseTSVector("'cat':1 '=cat':1 'dog':2 '=dog':2");
    expect(evaluateTSQuery(vector, parse("'cat' | 'dog'")), 'to equal', [
      { type: 'word', value: 'cat' },
      { type: 'word', value: 'dog' },
    ]);
    expect(evaluateTSQuery(vector, parse("'cat' | 'bird'")), 'to equal', [
      { type: 'word', value: 'cat' },
    ]);
  });

  it('excludes negated terms and represents successful pure negation with an empty list', () => {
    const vector = parseTSVector("'cat':1 '=cat':1 'dog':2 '=dog':2");
    expect(evaluateTSQuery(vector, parse("'cat' & !'dog'")), 'to be null');
    expect(
      evaluateTSQuery(parseTSVector("'cat':1 '=cat':1"), parse("'cat' & !'dog'")),
      'to equal',
      [{ type: 'word', value: 'cat' }],
    );
    expect(evaluateTSQuery(parseTSVector("'cat':1"), parse("!'dog'")), 'to equal', []);
    expect(evaluateTSQuery(parseTSVector("'dog':1"), parse("!'dog'")), 'to be null');
  });

  it('evaluates negated phrase operands in both directions', () => {
    expect(
      evaluateTSQuery(
        parseTSVector("'foo':1 '=foo':1 'bar':2 '=bar':2"),
        parse("'foo' <-> !'bar'"),
      ),
      'to be null',
    );
    expect(
      evaluateTSQuery(parseTSVector("'foo':1 '=foo':1"), parse("'foo' <-> !'bar'")),
      'to equal',
      [{ type: 'word', value: 'foo' }],
    );
    expect(
      evaluateTSQuery(
        parseTSVector("'foo':1 '=foo':1 'bar':2 '=bar':2"),
        parse("!'foo' <-> 'bar'"),
      ),
      'to be null',
    );
    expect(
      evaluateTSQuery(parseTSVector("'bar':1 '=bar':1"), parse("!'foo' <-> 'bar'")),
      'to equal',
      [{ type: 'word', value: 'bar' }],
    );
  });

  it('keeps a phrase span when intermediate exact lexemes are missing', () => {
    expect(
      evaluateTSQuery(parseTSVector("'a':1 'b':3 'c':4"), parse("'a' <2> 'b' <-> 'c'")),
      'to equal',
      [
        { type: 'word', value: 'a' },
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'b' },
            { type: 'word', value: 'c' },
          ],
        },
      ],
    );
    expect(
      evaluateTSQuery(parseTSVector("'a':1 'c':2 'b':3"), parse("'a' <2> 'b' <-> 'c'")),
      'to be null',
    );
  });

  it('evaluates negated alternatives inside phrases', () => {
    expect(
      evaluateTSQuery(parseTSVector("'cat':1 'bird':2"), parse("'cat' <-> (!'dog' | 'fish')")),
      'to equal',
      [{ type: 'word', value: 'cat' }],
    );
    expect(
      evaluateTSQuery(parseTSVector("'cat':1 'dog':2"), parse("'cat' <-> (!'dog' | 'fish')")),
      'to be null',
    );
    expect(
      evaluateTSQuery(parseTSVector("'cat':1 'fish':2"), parse("'cat' <-> (!'dog' | 'fish')")),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'cat' },
            { type: 'word', value: 'fish' },
          ],
        },
      ],
    );
    expect(evaluateTSQuery(parseTSVector("'cat':1"), parse("!'a' <-> !'b'")), 'to equal', []);
    expect(evaluateTSQuery(parseTSVector("'a':1 'b':2"), parse("!'a' <-> !'b'")), 'to equal', []);
  });

  it('keeps both branches when both negated alternatives match a phrase', () => {
    expect(
      evaluateTSQuery(
        parseTSVector("'cat':1 '=cat':1 'fish':2 '=fish':2"),
        parse("(!'dog' | 'cat') <-> (!'bird' | 'fish')"),
      ),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'cat' },
            { type: 'word', value: 'fish' },
          ],
        },
      ],
    );
  });

  it('aligns OR alternatives of different phrase widths like PostgreSQL', () => {
    const vector = parseTSVector("'cat':1 'bird':3 'red':5 'fox':6");

    for (const query of [
      "('cat' | ('red' <-> 'fox')) <-> 'bird'",
      "(('red' <-> 'fox') | 'cat') <-> 'bird'",
    ]) {
      expect(evaluateTSQuery(vector, parse(query)), 'to equal', [
        { type: 'word', value: 'cat' },
        { type: 'word', value: 'bird' },
      ]);
    }
  });

  it('keeps repeated words at different positions when zero-distance terms merge', () => {
    expect(
      evaluateTSQuery(parseTSVector("'foo':1,2 '=foo':1,2"), parse("'foo' <-> 'foo' <0> 'foo'")),
      'to equal',
      [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'foo' },
            { type: 'word', value: 'foo' },
          ],
        },
      ],
    );
  });

  it('extracts hashtags, mentions, UUIDs, and prefix matches', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const vector = parseTSVector(
      `'#hashtag':1 '@alice':2 '${id}':3 '=cat':4 '#tag_name':5 '@alice-1':6`,
    );
    expect(evaluateTSQuery(vector, parse("'#hashtag'")), 'to equal', [
      { type: 'hashtag', value: '#hashtag' },
    ]);
    expect(evaluateTSQuery(vector, parse("'@alice'")), 'to equal', [
      { type: 'mention', value: '@alice' },
    ]);
    expect(evaluateTSQuery(vector, parse(`'${id}'`)), 'to equal', [{ type: 'uuid', value: id }]);
    expect(evaluateTSQuery(vector, parse("'=cat':*")), 'to equal', [
      { type: 'word', value: 'cat' },
    ]);
    expect(evaluateTSQuery(vector, parse("'#tag':*")), 'to equal', [
      { type: 'hashtag', value: '#tag_name' },
    ]);
    expect(evaluateTSQuery(vector, parse("'@ali':*")), 'to equal', [
      { type: 'mention', value: '@alice' },
      { type: 'mention', value: '@alice-1' },
    ]);
  });

  it('resolves a plain word inside a hashtag to its exact word', () => {
    const vector = parseTSVector("'#foobar':1 '=bar':2 '=foo':1 'bar':2 'foo':1");
    expect(evaluateTSQuery(vector, parse("'foo'")), 'to equal', [{ type: 'word', value: 'foo' }]);
  });

  it('does not multiply runs when OR alternatives match the same word', () => {
    const positions = Array.from({ length: 256 }, (_, i) => i + 1).join(',');
    const vector = parseTSVector(`'=xxxx':${positions} 'xxxx':${positions}`);
    const query = Array(15).fill("( 'xxx':* | 'xxxx':* )").join(' <-> ');

    expect(evaluateTSQuery(vector, parse(query)), 'to equal', [
      { type: 'phrase', parts: Array(15).fill({ type: 'word', value: 'xxxx' }) },
    ]);
  });

  it('prefers a hashtag over its plain word regardless of the order of alternatives', () => {
    const vector = parseTSVector("'#cats':1 '=cats':1 '=sleep':2");

    for (const alternatives of ["'=cats' | '#cats'", "'#cats' | '=cats'"]) {
      expect(evaluateTSQuery(vector, parse(`( ${alternatives} ) <-> '=sleep'`)), 'to equal', [
        {
          type: 'phrase',
          parts: [
            { type: 'hashtag', value: '#cats' },
            { type: 'word', value: 'sleep' },
          ],
        },
      ]);
    }
  });

  it('gives up on highlighting when a phrase exceeds the run limit', () => {
    const vector = parseTSVector("'=bar':2,4 '=foo':1,3");
    const query = parse("'=foo' <-> '=bar'");

    expect(evaluateTSQuery(vector, query, 1), 'to equal', []);
    expect(evaluateTSQuery(vector, query, 2), 'to equal', [
      {
        type: 'phrase',
        parts: [
          { type: 'word', value: 'foo' },
          { type: 'word', value: 'bar' },
        ],
      },
    ]);
  });

  it('does not turn an exceeded run limit inside a negated phrase into a match', () => {
    const vector = parseTSVector("'=bar':2,4 '=foo':1,3");
    const query = parse("'=foo' & !( '=foo' <-> '=bar' )");

    expect(evaluateTSQuery(vector, query, 1), 'to equal', []);
    expect(evaluateTSQuery(vector, query, 2), 'to be null');
  });

  it('returns null for null and non-matching queries', () => {
    const vector = parseTSVector("'cat':1");
    expect(evaluateTSQuery(vector, null), 'to be null');
    expect(evaluateTSQuery(vector, parse("'dog'")), 'to be null');
  });
});
