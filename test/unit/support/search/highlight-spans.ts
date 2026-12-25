import expect from 'unexpected';

import {
  findHighlightSpans,
  normalizeWithMap,
} from '../../../../app/support/search/highlight-spans';
import { normalizeText } from '../../../../app/support/search/norm';
import type { ExtractedTerm } from '../../../../app/support/search/ts-eval';

describe('search:normalizeWithMap', () => {
  it('matches shared normalization for NFC and NFD diacritics', () => {
    const texts = [
      'É apenas uma publicação',
      'É apenas uma publicação'.normalize('NFD'),
      'Ёлка и йод',
      'Ёлка и йод'.normalize('NFD'),
    ];

    for (const text of texts) {
      const result = normalizeWithMap(text);
      expect(result.normalized, 'to equal', normalizeText(text));
      expect(result.starts.length, 'to equal', result.normalized.length);
      expect(result.ends.length, 'to equal', result.normalized.length);
    }
  });

  it('normalizes apostrophes and maps surrogate pairs and combining marks to whole clusters', () => {
    expect(normalizeWithMap("don't").normalized, 'to equal', 'don t');

    const emojiText = '🐱 É apenas uma publicação';
    const emojiResult = normalizeWithMap(emojiText);
    const emojiSpan = findHighlightSpans(emojiText, [{ type: 'word', value: 'publicacao' }]);
    expect(emojiSpan, 'to have length', 1);
    expect(emojiText.slice(...emojiSpan[0]), 'to equal', 'publicação');
    expect(emojiResult.starts.slice(0, 2), 'to equal', [0, 0]);
    expect(emojiResult.ends.slice(0, 2), 'to equal', [2, 2]);

    const decomposed = 'e\u0301lan';
    const result = normalizeWithMap(decomposed);
    expect(result.normalized, 'to equal', 'elan');
    expect(result.starts[0], 'to equal', 0);
    expect(result.ends[0], 'to equal', 2);
    const span = findHighlightSpans(decomposed, [{ type: 'word', value: 'elan' }]);
    expect(decomposed.slice(...span[0]), 'to equal', decomposed);

    const leadingMark = '\u0301cat';
    const leadingResult = normalizeWithMap(leadingMark);
    expect(leadingResult.normalized, 'to equal', normalizeText(leadingMark));
    expect(leadingResult.starts.length, 'to equal', leadingResult.normalized.length);
    expect(findHighlightSpans(leadingMark, [{ type: 'word', value: 'cat' }]), 'to equal', [[1, 4]]);
  });
});

describe('search:findHighlightSpans', () => {
  it('returns no spans for empty text or an empty term list', () => {
    expect(findHighlightSpans('', [{ type: 'word', value: 'cat' }]), 'to equal', []);
    expect(findHighlightSpans('cat', []), 'to equal', []);
  });

  it('matches whole Unicode words with letter and digit boundaries', () => {
    const text = 'кот котёнок cat scatter 123abc abc123';
    expect(
      findHighlightSpans(text, [
        { type: 'word', value: 'кот' },
        { type: 'word', value: 'cat' },
        { type: 'word', value: '123abc' },
        { type: 'word', value: 'abc123' },
      ]),
      'to equal',
      [
        [0, 3],
        [12, 15],
        [24, 30],
        [31, 37],
      ],
    );
  });

  it('matches phrases across punctuation and apostrophes', () => {
    expect(
      findHighlightSpans('hello, world!', [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'hello' },
            { type: 'word', value: 'world' },
          ],
        },
      ]),
      'to equal',
      [[0, 12]],
    );
    expect(
      findHighlightSpans("don't stop", [
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'don' },
            { type: 'word', value: 't' },
            { type: 'word', value: 'stop' },
          ],
        },
      ]),
      'to equal',
      [[0, 10]],
    );
  });

  it('matches hashtags with optional underscore and hyphen separators', () => {
    const text = '#foo_bar #foo-bar #foobar #__foo--bar__';
    expect(findHighlightSpans(text, [{ type: 'hashtag', value: '#foobar' }]), 'to equal', [
      [0, 8],
      [9, 17],
      [18, 25],
      [26, 39],
    ]);
  });

  it('matches a complete mention without matching its prefix inside a longer mention', () => {
    expect(
      findHighlightSpans('@alice @alice-1', [{ type: 'mention', value: '@alice' }]),
      'to equal',
      [[0, 6]],
    );
    expect(findHighlightSpans('@alice-1', [{ type: 'mention', value: '@alice-1' }]), 'to equal', [
      [0, 8],
    ]);
  });

  it('matches standalone UUIDs', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const text = `before ${id} after`;
    const start = text.indexOf(id);
    expect(findHighlightSpans(text, [{ type: 'uuid', value: id }]), 'to equal', [
      [start, start + id.length],
    ]);
  });

  it('highlights a full URL when decoded link text matches, without partial URL spans', () => {
    const url = 'https://ru.wikipedia.org/wiki/%D0%9A%D0%BE%D1%82';
    expect(findHighlightSpans(url, [{ type: 'word', value: 'кот' }]), 'to equal', [
      [0, url.length],
    ]);
    expect(
      findHighlightSpans('https://xn--e1afmkfd.example/path', [{ type: 'word', value: 'пример' }]),
      'to equal',
      [[0, 'https://xn--e1afmkfd.example/path'.length]],
    );
    const pathUrl = 'https://example.com/cats';
    expect(findHighlightSpans(pathUrl, [{ type: 'word', value: 'cats' }]), 'to equal', [
      [0, pathUrl.length],
    ]);
  });

  it('highlights a URL containing a matching UUID as one full link range', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    const url = `https://example.com/posts/${id}`;
    expect(findHighlightSpans(url, [{ type: 'uuid', value: id }]), 'to equal', [[0, url.length]]);
  });

  it('highlights non-link words alongside matching full URLs', () => {
    const url = 'https://ru.wikipedia.org/wiki/%D0%9A%D0%BE%D1%82';
    const text = `кот and ${url}`;
    expect(findHighlightSpans(text, [{ type: 'word', value: 'кот' }]), 'to equal', [
      [0, 3],
      [8, 8 + url.length],
    ]);
  });

  it('merges overlapping and adjacent ranges', () => {
    expect(
      findHighlightSpans('cat dog', [
        { type: 'word', value: 'cat' },
        {
          type: 'phrase',
          parts: [
            { type: 'word', value: 'cat' },
            { type: 'word', value: 'dog' },
          ],
        },
        { type: 'word', value: 'dog' },
      ]),
      'to equal',
      [[0, 7]],
    );
  });

  it('falls back to individual atoms for phrases crossing plain text and a link', () => {
    const url = 'https://example.com/cats';
    const text = `see ${url}`;
    const term: ExtractedTerm = {
      type: 'phrase',
      parts: [
        { type: 'word', value: 'see' },
        { type: 'word', value: 'example' },
      ],
    };
    expect(findHighlightSpans(text, [term]), 'to equal', [
      [0, 3],
      [4, 4 + url.length],
    ]);
  });
});
