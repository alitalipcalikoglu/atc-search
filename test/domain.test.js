import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SearchError } from '../src/domain/errors.js';
import { Highlighter } from '../src/domain/highlighter.js';
import { QueryParser } from '../src/domain/query-parser.js';
import { TextFold } from '../src/domain/text-fold.js';

test('TextFold: case, diacritics, Turkish i', () => {
  assert.equal(TextFold.fold('Kırmızı ÇİLEK reçeli İstanbul Straße'), 'kirmizi cilek receli istanbul straße');
  assert.deepEqual(TextFold.tokens('a-b, c9!').map((t) => [t.text, t.start, t.end]), [['a', 0, 1], ['b', 2, 3], ['c9', 5, 7]]);
});

test('QueryParser: words, phrases, exclusions, prefix on the last word, safe against FTS syntax', () => {
  assert.deepEqual(QueryParser.parse('Kırmızı elbise'), { match: '"kirmizi" AND "elbise"*', terms: [{ text: 'kirmizi', prefix: false }, { text: 'elbise', prefix: true }], corrected: null });
  assert.equal(QueryParser.parse('"yazlık elbise" pamuk -polyester').match, '"yazlik elbise" AND "pamuk" NOT "polyester"');
  assert.equal(QueryParser.parse('a OR b NEAR(c) 10:30 ^*').match, '"a" AND "or" AND "b" AND "near c" AND "10 30"*', 'operators are plain words; punctuation-joined input becomes a phrase; the last usable term gets the prefix');
  assert.deepEqual(QueryParser.parse('  -  "" '), { match: '', terms: [], corrected: null });
  assert.throws(() => QueryParser.parse('-pamuk'), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY', 'an exclusion alone is refused: browse mode would return everything, the excluded included');
  assert.throws(() => QueryParser.parse('x'.repeat(501)), /500 characters/);
});

test('Highlighter: marks original spelling, escapes HTML, snippets around the first hit', () => {
  const h = new Highlighter(QueryParser.parse('kirmizi elb').terms);
  assert.equal(h.mark('Kırmızı <b>Elbise</b> & mavi'), '<mark>Kırmızı</mark> &lt;b&gt;<mark>Elbise</mark>&lt;/b&gt; &amp; mavi');
  const body = `${'lorem ipsum '.repeat(30)}Kırmızı elbise burada. ${'dolor sit '.repeat(20)}`;
  const s = h.snippet(body, 80);
  assert.ok(s.startsWith('…') && s.endsWith('…') && s.includes('<mark>Kırmızı</mark> <mark>elbise</mark>'), s);
  assert.equal(new Highlighter([]).snippet('short text', 80), 'short text');
});

test('TurkishStemmer: case, possessive and plural suffixes, at least three letters left', async () => {
  const { TurkishStemmer } = await import('../src/domain/turkish-stemmer.js');
  const { TextFold } = await import('../src/domain/text-fold.js');
  const stem = (/** @type {string} */ w) => TurkishStemmer.stem(TextFold.fold(w));
  for (const w of ['kitap', 'kitaplar', 'kitapları', 'kitaplarımızdan', 'kitapta', 'kitabın'.replace('b', 'p')]) assert.equal(stem(w), 'kitap', w);
  assert.equal(stem('evlerde'), 'evler', 'a stem keeps three letters');
  assert.equal(stem('masada'), 'masa');
  assert.equal(stem('öğretmenlerimize'), 'ogretmen');
  assert.equal(stem('2024'), '2024');
  assert.equal(stem('ev'), 'ev');
  assert.deepEqual(['kanun', 'sabun', 'okulun', 'kalemin', 'kitabin', 'masalar', 'evler'].map(stem), ['kanun', 'sabun', 'okul', 'kalem', 'kitab', 'masa', 'evler'], 'vowel harmony: a suffix is taken only after a vowel it can follow');
});
