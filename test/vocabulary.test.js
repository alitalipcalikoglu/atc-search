import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Analyzer } from '../src/domain/analyzer.js';
import { SearchError } from '../src/domain/errors.js';
import { QueryParser } from '../src/domain/query-parser.js';
import { Terms } from '../src/domain/terms.js';
import { Vocabulary } from '../src/domain/vocabulary.js';
import { PRODUCTS, READ_KEY, WRITE_KEY, bearer, buildApp, testService } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const code = (/** @type {string} */ c) => (/** @type {unknown} */ e) => e instanceof SearchError && e.code === c;

test('QueryParser: field queries map to FTS5 column filters; unknown fields and exclusions alone are INVALID_QUERY', () => {
  assert.equal(QueryParser.parse('title:foo body:"bar baz" -tags:x').match, 'title : "foo" AND body : "bar baz" NOT tags : "x"');
  assert.equal(QueryParser.parse('Title:Elb').match, 'title : "elb"*', 'field names are case-insensitive; the last word is still a prefix');
  assert.equal(QueryParser.parse('kot -body:"kirmizi astar"').match, '"kot" NOT body : "kirmizi astar"');
  assert.throws(() => QueryParser.parse('price:10'), (e) => code('INVALID_QUERY')(e) && /unknown field "price"/.test(String(/** @type {Error} */ (e).message)));
  assert.throws(() => QueryParser.parse('https://example.com'), code('INVALID_QUERY'), 'a URL reads as a field query; quote it to search for it');
  assert.equal(QueryParser.parse('"https://example.com"').match, '"https example com"');
  assert.throws(() => QueryParser.parse('-tags:x'), code('INVALID_QUERY'), 'a negated field alone is still exclusions only');
  assert.throws(() => QueryParser.parse('-foo -bar'), code('INVALID_QUERY'));
});

test('QueryParser: synonyms become OR groups, stop-words are dropped unless nothing else is left', () => {
  const analyzer = Analyzer.for('none');
  const vocabulary = new Vocabulary({ synonyms: JSON.stringify([['tv', 'televizyon', 'smart tv'], ['kot', 'denim']]), stopwords: JSON.stringify(['ve', 'ile']) }, analyzer);
  const parse = (/** @type {string} */ q) => QueryParser.parse(q, (w) => w, { vocabulary });
  assert.equal(parse('tv ve kot').match, '("tv" OR "televizyon" OR "smart tv") AND ("kot"* OR "denim")', 'the stop-word goes; synonyms of every word');
  assert.equal(parse('tv kot ve').match, '("tv" OR "televizyon" OR "smart tv") AND ("kot" OR "denim")', 'a dropped last word takes its prefix with it');
  assert.equal(parse('denim').match, '("denim"* OR "kot")', 'the typed word keeps its prefix, synonyms match whole');
  assert.equal(parse('title:televizyon').match, 'title : ("televizyon"* OR "tv" OR "smart tv")', 'a field filter covers the whole group');
  assert.equal(parse('ve').match, '"ve"*', 'a query of stop-words only is searched as typed');
  assert.equal(parse('"kot ve denim"').match, '"kot ve denim"', 'phrases are left alone');
  assert.ok(parse('tv').terms.some((t) => t.text === 'televizyon'), 'synonyms are highlighted too');
});

test('Vocabulary: validation, folding and the 1 000-entry caps', () => {
  assert.deepEqual(Vocabulary.synonymGroups([['  TV ', 'tv', 'Televizyon'], ['a  b', 'c']]), [['TV', 'Televizyon'], ['a b', 'c']], 'trimmed, collapsed, folded duplicates dropped');
  assert.throws(() => Vocabulary.synonymGroups([['tv', 'TV']]), code('INVALID_QUERY'), 'one distinct entry is no group');
  assert.throws(() => Vocabulary.synonymGroups([['tv', '!!']]), code('INVALID_QUERY'));
  assert.throws(() => Vocabulary.synonymGroups(Array.from({ length: 1001 }, (_, i) => [`a${i}`, `b${i}`])), code('BATCH_TOO_LARGE'));
  assert.equal(Vocabulary.synonymGroups(Array.from({ length: 1000 }, (_, i) => [`a${i}`, `b${i}`])).length, 1000);
  assert.deepEqual(Vocabulary.stopwords(['Ve', 've', 'İLE']), ['Ve', 'İLE']);
  assert.throws(() => Vocabulary.stopwords(['two words']), code('INVALID_QUERY'));
  assert.throws(() => Vocabulary.stopwords(Array.from({ length: 1001 }, (_, i) => `w${i}`)), code('BATCH_TOO_LARGE'));
  const v = new Vocabulary({ synonyms: JSON.stringify([['Kitaplar', 'Eserler']]), stopwords: JSON.stringify(['İLE']) }, Analyzer.for('tr'));
  assert.deepEqual([v.isStop('ile'), v.synonyms.get('kitap'), v.synonyms.get('eser')], [true, ['"eser"'], ['"kitap"']], 'entries go through the index analyzer (stemmed for tr)');
});

test('Terms: padded trigrams and Dice similarity', () => {
  assert.deepEqual(Terms.grams('kot'), [' ko', 'kot', 'ot ']);
  assert.deepEqual(Terms.grams('a'), [' a ']);
  assert.deepEqual(Terms.grams('çöş'), [' çö', 'çöş', 'öş '], 'code points, not UTF-16 units');
  assert.equal(Terms.dice(4, 6, 7).toFixed(3), '0.615');
  assert.equal(Terms.of(Analyzer.for('none'), ['Kırmızı ELBİSE', 'kirmizi', 'x'.repeat(41)]).size, 2, 'folded, distinct, overlong tokens skipped');
});

test('SearchService: synonyms and stop-words per index, applied at query time and shown on the index', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', PRODUCTS, 'indexer');
  assert.equal(s.search('products', { q: 'jean' }).total, 0);
  s.setSynonyms('products', [['jean', 'kot'], ['ceket', 'mont']]);
  assert.deepEqual(s.search('products', { q: 'jean' }).items.map((h) => h.id), ['p2'], 'jean finds the "kot" document');
  assert.deepEqual(s.search('products', { q: 'mont' }).items.map((h) => h.id), ['p3']);
  assert.equal(s.search('products', { q: 'ahşap ve kırılmaz' }).total, 0, 'without stop-words "ve" must match');
  s.setStopwords('products', ['ve', 'için']);
  assert.deepEqual(s.search('products', { q: 'ahşap ve kırılmaz' }).items.map((h) => h.id), ['p4']);
  const row = s.getIndex('products');
  assert.deepEqual([JSON.parse(row.synonyms), JSON.parse(row.stopwords)], [[['jean', 'kot'], ['ceket', 'mont']], ['ve', 'için']]);
  s.setSynonyms('products', []);
  assert.equal(s.search('products', { q: 'jean' }).total, 0, 'an empty list removes them');
  assert.throws(() => s.setStopwords('missing', []), code('INDEX_NOT_FOUND'));
});

test('SearchService: typo tolerance corrects a word with no hit to the closest indexed terms (opt-in per request or per index)', () => {
  const { service: s, documents } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', PRODUCTS, 'indexer');
  assert.equal(s.search('products', { q: 'kirmzi' }).total, 0, 'off by default');
  let r = s.search('products', { q: 'kirmzi', typo: true, highlight: true });
  assert.deepEqual([r.items.map((h) => h.id), r.corrected], [['p1', 'p3'], { from: 'kirmzi', to: 'kirmizi' }]);
  assert.equal(r.items[0].highlights?.title, '<mark>Kırmızı</mark> Yazlık Elbise', 'the corrected word is highlighted');
  r = s.search('products', { q: 'pantolonn deri', typo: true });
  assert.deepEqual([r.corrected, r.total], [{ from: 'pantolonn deri', to: 'pantolon deri' }, 0], 'only the word without a hit is corrected; the rest still applies');
  assert.equal(s.search('products', { q: 'dery', typo: true }).corrected, null, 'Dice below 0.6 (dery/deri = 0.5) is not a correction');
  assert.equal(s.search('products', { q: 'kirmizi', typo: true }).corrected, null, 'a word with hits is left alone');
  assert.equal(s.search('products', { q: 'zzzzqq', typo: true }).corrected, null, 'nothing close enough: no correction');
  assert.equal(s.search('products', { q: 'kir', typo: true }).corrected, null, 'a prefix of an indexed term is a hit');
  s.updateIndex('products', { typoTolerance: true });
  assert.equal(s.search('products', { q: 'kirmzi' }).total, 2, 'the index setting turns it on');
  assert.equal(s.search('products', { q: 'kirmzi', typo: false }).total, 0, 'a request can still turn it off');
  // Term rows follow the documents.
  assert.ok(documents.knows('products', 'askisi', false));
  s.removeDocument('products', 'p4');
  assert.equal(documents.knows('products', 'askisi', false), false, 'a term no document holds any more is gone');
  assert.ok(documents.knows('products', 'elbise', false), 'a term other documents hold stays');
  s.upsert('products', [{ ...PRODUCTS[0], title: 'Turuncu Yazlık Elbise' }], 'indexer');
  assert.deepEqual([documents.knows('products', 'turuncu', false), documents.knows('products', 'kirmizi', false)], [true, true], 'p3 still holds kirmizi');
  s.upsert('products', [{ ...PRODUCTS[2], body: 'Gerçek deri.' }], 'indexer');
  assert.equal(documents.knows('products', 'kirmizi', false), false);
  const counts = documents.termCounts('products');
  assert.deepEqual(documents.rebuildTerms('products', Analyzer.for('none')), counts, 'incremental rows equal a rebuild');
  s.clearIndex('products');
  assert.deepEqual(documents.termCounts('products'), { terms: 0, trigrams: 0 });
});

test('SearchService: typo tolerance on a Turkish index compares stems; a language switch rebuilds the terms', () => {
  const { service: s, documents } = testService();
  s.createIndex({ name: 'blog', language: 'tr' }, 'console');
  s.upsert('blog', [{ id: 'b1', title: 'Kitaplarımızdan seçmeler' }], 'indexer');
  assert.ok(documents.knows('blog', 'kitap', false));
  assert.deepEqual(s.search('blog', { q: 'kitab', typo: true }).corrected, { from: 'kitab', to: 'kitap' }, 'kitab/kitap: Dice exactly 0.6');
  assert.deepEqual(s.search('blog', { q: 'kitaplr', typo: true }).corrected, { from: 'kitaplr', to: 'kitap' });
  s.updateIndex('blog', { language: 'none' });
  assert.deepEqual([documents.knows('blog', 'kitap', false), documents.knows('blog', 'kitaplarimizdan', false)], [false, true]);
});

test('API: PUT synonyms and stopwords (write role, 413 above 1 000 entries, audited), GET index reports them, typo and corrected over HTTP', async (t) => {
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const { app } = await buildApp(undefined, { audit });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'products', typoTolerance: false } });
  await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: PRODUCTS } });
  let res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/synonyms', headers: bearer(WRITE_KEY), payload: { groups: [['jean', 'kot']] } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(json(res).index.synonyms, [['jean', 'kot']]);
  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/stopwords', headers: bearer(WRITE_KEY), payload: { words: ['ve'] } });
  assert.deepEqual([res.statusCode, json(res).index.stopwords], [200, ['ve']]);
  res = await app.inject({ url: '/v1/indexes/products', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).index.synonyms, json(res).index.stopwords, json(res).index.typoTolerance, json(res).index.sync], [[['jean', 'kot']], ['ve'], false, null]);
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/indexes/products/synonyms', headers: bearer(READ_KEY), payload: { groups: [] } })).statusCode, 403);
  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/stopwords', headers: bearer(WRITE_KEY), payload: { words: Array.from({ length: 1001 }, (_, i) => `w${i}`) } });
  assert.deepEqual([res.statusCode, json(res).error.code], [413, 'BATCH_TOO_LARGE']);
  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/synonyms', headers: bearer(WRITE_KEY), payload: { groups: [['only']] } });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'VALIDATION_FAILED']);
  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/synonyms', headers: bearer(WRITE_KEY), payload: { groups: [['a', 'b']], extra: 1 } });
  assert.equal(res.statusCode, 400, 'unknown fields are refused');
  res = await app.inject({ url: '/v1/indexes/products/search?q=jean', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items.map((/** @type {any} */ h) => h.id), json(res).corrected], [['p2'], null]);
  res = await app.inject({ url: '/v1/indexes/products/search?q=kirmzi&typo=true', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).total, json(res).corrected], [2, { from: 'kirmzi', to: 'kirmizi' }]);
  res = await app.inject({ method: 'POST', url: '/v1/indexes/products/search', headers: bearer(READ_KEY), payload: { q: 'kirmzi', typo: true } });
  assert.equal(json(res).total, 2);
  res = await app.inject({ url: '/v1/indexes/products/search?q=title:pantolon', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ h) => h.id), ['p2']);
  res = await app.inject({ url: '/v1/indexes/products/search?q=price:10', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_QUERY']);
  res = await app.inject({ method: 'PATCH', url: '/v1/indexes/products', headers: bearer(WRITE_KEY), payload: { typoTolerance: true } });
  assert.equal(json(res).index.typoTolerance, true);
  const actions = audit.buffer.map((e) => `${e.action}:${e.outcome}`);
  assert.deepEqual(actions.filter((a) => /synonyms|stopwords/.test(a)), ['atc-search.synonyms.update:success', 'atc-search.stopwords.update:success', 'atc-search.synonyms.update:denied']);
  const meta = audit.buffer.find((e) => e.action === 'atc-search.synonyms.update')?.meta;
  assert.deepEqual(meta, { groups: 1 }, 'the audit meta carries counts, not the words');
});
