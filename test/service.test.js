import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cursor, CursorError } from '@atc-web/atc-service-core/pagination';
import { SearchError } from '../src/domain/errors.js';
import { PRODUCTS, testService } from './helpers.js';

test('SearchService: indexes, batch upsert (all or nothing), documents, clear, delete', () => {
  const { service: s, indexes, documents } = testService();
  const idx = s.createIndex({ name: 'products', description: 'Shop catalogue', weights: { title: 8 }, facets: ['color', 'brand', 'tags'] }, 'console');
  assert.deepEqual(JSON.parse(idx.weights), { title: 8, body: 1, tags: 3 });
  assert.throws(() => s.createIndex({ name: 'products' }, 'console'), (e) => e instanceof SearchError && e.code === 'INDEX_EXISTS');
  assert.throws(() => s.createIndex({ name: 'x', facets: ['bad key!'] }, 'console'), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY');
  assert.throws(() => s.createIndex({ name: 'x', weights: { body: 500 } }, 'console'), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY');
  assert.deepEqual(s.upsert('products', PRODUCTS, 'indexer'), { created: 4, updated: 0 });
  assert.deepEqual(s.upsert('products', [{ ...PRODUCTS[0], title: 'Kırmızı Yazlık Elbise (yeni)' }], 'indexer'), { created: 0, updated: 1 });
  assert.equal(s.getDocument('products', 'p1').title, 'Kırmızı Yazlık Elbise (yeni)');
  assert.deepEqual(indexes.counts().get('products')?.documents, 4);
  // A bad document in the batch rejects the whole batch.
  assert.throws(() => s.upsert('products', [{ id: 'p9', title: 'ok' }, { id: 'p10', title: '' }], 'indexer'), (e) => e instanceof SearchError && e.code === 'INVALID_DOCUMENT' && /documents\[1\]\.title/.test(e.message));
  assert.equal(documents.get('products', 'p9'), undefined, 'nothing landed');
  assert.throws(() => s.upsert('products', [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }], 'indexer'), /duplicate ids/);
  assert.throws(() => s.upsert('products', Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, title: 'x' })), 'indexer'), (e) => e instanceof SearchError && e.code === 'BATCH_TOO_LARGE');
  assert.throws(() => s.upsert('products', [{ id: 'big', title: 'x', body: 'y'.repeat(70_000) }], 'indexer'), (e) => e instanceof SearchError && e.code === 'DOCUMENT_TOO_LARGE');
  assert.throws(() => s.upsert('products', [{ id: 'a', title: 'x', attrs: { tags: 'nope' } }], 'indexer'), /attrs key "tags"/);
  assert.throws(() => s.upsert('products', [{ id: 'a', title: 'x', attrs: { nested: /** @type {any} */ ({ a: 1 }) } }], 'indexer'), /must be a string, number, boolean/);
  assert.throws(() => s.upsert('nope', [{ id: 'a', title: 'x' }], 'indexer'), (e) => e instanceof SearchError && e.code === 'INDEX_NOT_FOUND');
  s.removeDocument('products', 'p4');
  assert.throws(() => s.getDocument('products', 'p4'), (e) => e instanceof SearchError && e.code === 'DOCUMENT_NOT_FOUND');
  assert.equal(s.search('products', { q: 'askı' }).total, 0, 'full-text row removed with the document');
  s.updateIndex('products', { description: 'd2', weights: { body: 2 }, facets: ['brand'] });
  assert.deepEqual([JSON.parse(s.getIndex('products').weights), JSON.parse(s.getIndex('products').facets)], [{ title: 8, body: 2, tags: 3 }, ['brand']]);
  assert.equal(s.clearIndex('products'), 3);
  assert.equal(s.search('products', { q: '' }).total, 0);
  s.upsert('products', PRODUCTS.slice(0, 2), 'indexer');
  s.removeIndex('products');
  assert.throws(() => s.getIndex('products'), (e) => e instanceof SearchError && e.code === 'INDEX_NOT_FOUND');
  assert.equal(documents.total(), 0, 'documents go with the index');
});

test('SearchService: ranking, Turkish folding, prefix, phrases, exclusion, highlights', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', PRODUCTS, 'indexer');
  let r = s.search('products', { q: 'kirmizi', highlight: true });
  assert.deepEqual(r.items.map((h) => h.id), ['p1', 'p3'], 'title hit ranks above body hit');
  assert.equal(r.total, 2);
  assert.equal(r.items[0].highlights?.title, '<mark>Kırmızı</mark> Yazlık Elbise');
  assert.match(String(r.items[1].highlights?.body), /<mark>kırmızı<\/mark> astarlı/);
  assert.ok(typeof r.items[0].score === 'number' && r.items[0].score > (r.items[1].score ?? 0));
  assert.deepEqual(s.search('products', { q: 'elb' }).items.map((h) => h.id), ['p1', 'p4'], 'prefix on the last term');
  assert.deepEqual(s.search('products', { q: '"kot pantolon"' }).items.map((h) => h.id), ['p2']);
  assert.deepEqual(s.search('products', { q: 'elbise -askısı' }).items.map((h) => h.id), ['p1']);
  assert.deepEqual(s.search('products', { q: 'İSTANBUL' }).items, []);
  assert.deepEqual(s.search('products', { q: 'yaz' }).items.map((h) => h.id), ['p1'], 'tags are searchable');
  assert.equal(s.search('products', { q: 'a OR b) AND (' }).total, 0, 'FTS syntax in input is harmless');
  assert.deepEqual(s.search('products', { q: '', sort: 'newest' }).items.map((h) => h.id), ['p4', 'p3', 'p2', 'p1'], 'browse newest first');
  const first = s.search('products', { q: '', sort: 'oldest', limit: 2 });
  assert.deepEqual(first.items.map((h) => h.id), ['p1', 'p2']);
  const second = s.search('products', { q: '', sort: 'oldest', limit: 2, cursor: String(first.nextCursor) });
  assert.deepEqual([second.items.map((h) => h.id), second.nextCursor], [['p3', 'p4'], null], 'cursor continues; last page has no cursor');
  assert.throws(() => s.search('products', { q: 'x', cursor: Cursor.encode({ o: 20000 }) }), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY');
  assert.throws(() => s.search('products', { q: 'x', cursor: 'bogus' }), (e) => e instanceof CursorError && e.code === 'INVALID_CURSOR');
  assert.throws(() => s.search('products', { q: 'x', cursor: Buffer.from('o:2').toString('base64url') }), CursorError, 'the earlier offset format is refused');
  assert.throws(() => s.search('products', { q: '-elbise' }), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY', 'an exclusion alone is refused instead of browsing everything, the excluded included');
  assert.equal(s.searches.get('products'), 10, 'the rejected search is not counted');
});

test('SearchService: filters (AND across keys, OR within), facets over the matched set, suggestions', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'products', facets: ['color', 'brand'] }, 'console');
  s.upsert('products', PRODUCTS, 'indexer');
  assert.deepEqual(s.search('products', { q: '', filters: { brand: ['Mavi'] } }).items.map((h) => h.id).sort(), ['p1', 'p2']);
  assert.deepEqual(s.search('products', { q: '', filters: { brand: ['Mavi'], color: ['blue'] } }).items.map((h) => h.id), ['p2'], 'AND across keys');
  assert.deepEqual(s.search('products', { q: '', filters: { color: ['blue', 'black'] } }).items.map((h) => h.id).sort(), ['p2', 'p3'], 'OR within a key');
  assert.deepEqual(s.search('products', { q: '', filters: { sizes: ['M'] } }).items.map((h) => h.id).sort(), ['p1', 'p2'], 'array attributes filter per element');
  assert.deepEqual(s.search('products', { q: '', filters: { inStock: ['true'] } }).total, 3, 'booleans and numbers filter as strings');
  assert.deepEqual(s.search('products', { q: '', filters: { tags: ['kış'] } }).items.map((h) => h.id), ['p3']);
  const r = s.search('products', { q: 'elbise', facets: ['brand', 'color', 'tags'] });
  assert.deepEqual(r.facets, { brand: [{ value: 'IKEA', count: 1 }, { value: 'Mavi', count: 1 }], color: [{ value: 'brown', count: 1 }, { value: 'red', count: 1 }], tags: [{ value: 'aksesuar', count: 1 }, { value: 'elbise', count: 1 }, { value: 'yaz', count: 1 }] }, 'facets count the matched set only');
  assert.deepEqual(s.search('products', { q: '', facets: ['brand'], filters: { inStock: ['true'] } }).facets.brand, [{ value: 'Mavi', count: 2 }, { value: 'IKEA', count: 1 }]);
  assert.throws(() => s.search('products', { q: '', filters: { 'bad key': ['x'] } }), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY');
  assert.deepEqual(s.suggest('products', 'elb').map((x) => x.id).sort(), ['p1', 'p4']);
  assert.deepEqual(s.suggest('products', 'Kırm').map((x) => x.title), ['Kırmızı Yazlık Elbise']);
  assert.deepEqual(s.suggest('products', 'astar'), [], 'suggestions look at titles only');
  assert.deepEqual(s.suggest('products', '   '), []);
});

test('SearchService: edge cases (replace keeps one row, removed documents vanish, unicode and quotes, unknown index, limits)', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'notes' }, 'console');
  s.upsert('notes', [{ id: 'a', title: 'Alpha release notes' }, { id: 'b', title: 'Beta' }], 'indexer');
  const again = s.upsert('notes', [{ id: 'a', title: 'Gamma rewrite' }], 'indexer');
  assert.deepEqual([again.created, again.updated], [0, 1]);
  assert.equal(s.search('notes', { q: 'alpha' }).total, 0, 'the old text is gone after an update');
  assert.deepEqual(s.search('notes', { q: 'gamma' }).items.map((h) => h.id), ['a']);
  s.removeDocument('notes', 'a');
  assert.equal(s.search('notes', { q: 'gamma' }).total, 0, 'a deleted document is not found');
  assert.throws(() => s.getDocument('notes', 'a'), (e) => e instanceof SearchError && e.code === 'DOCUMENT_NOT_FOUND');
  assert.throws(() => s.search('missing', { q: 'x' }), (e) => e instanceof SearchError && e.code === 'INDEX_NOT_FOUND');
  s.upsert('notes', [{ id: 'u', title: "O'Reilly \"quoted\" ğüşiöç <b>html</b>" }], 'indexer');
  assert.deepEqual(s.search('notes', { q: 'gusioc' }).items.map((h) => h.id), ['u'], 'diacritics fold');
  assert.deepEqual(s.search('notes', { q: '"quoted"' }).items.map((h) => h.id), ['u']);
  assert.match(String(s.search('notes', { q: 'html', highlight: true }).items[0].highlights?.title), /&lt;b&gt;<mark>html<\/mark>&lt;\/b&gt;/, 'markup in the text is escaped');
  assert.equal(s.clearIndex('notes'), 2, 'clear reports the removed count');
  assert.equal(s.search('notes', { q: '', sort: 'newest' }).total, 0);
});

test('SearchService: a Turkish index finds inflected forms; switching the language reindexes', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'blog', language: 'tr' }, 'console');
  s.upsert('blog', [{ id: 'b1', title: 'Kitaplarımızdan seçmeler', body: 'Öğretmenlerimize teşekkürler.' }, { id: 'b2', title: 'Bahçe işleri' }], 'indexer');
  assert.deepEqual(s.search('blog', { q: 'kitap' }).items.map((h) => h.id), ['b1']);
  assert.deepEqual(s.search('blog', { q: 'öğretmen' }).items.map((h) => h.id), ['b1']);
  assert.deepEqual(s.search('blog', { q: 'kitapları seçme' }).items.map((h) => h.id), ['b1']);
  assert.equal(s.search('blog', { q: 'kitap', highlight: true }).items[0].highlights?.title, '<mark>Kitaplarımızdan</mark> seçmeler', 'the inflected word is marked');
  s.updateIndex('blog', { language: 'none' });
  assert.equal(s.search('blog', { q: '"öğretmen"' }).total, 0, 'without stemming the inflected form no longer matches a whole word');
  s.updateIndex('blog', { language: 'tr' });
  assert.equal(s.search('blog', { q: '"öğretmen"' }).total, 1);
  assert.throws(() => s.createIndex({ name: 'x', language: /** @type {any} */ ('de') }, 'console'), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY');
});

test('DocumentStore: filter values do not change the SQL shape, and the statement cache is bounded', () => {
  const { service: s, documents } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', PRODUCTS, 'indexer');
  s.search('products', { q: '', filters: { color: ['c0'] } });
  const before = documents.cache.size;
  for (let i = 2; i <= 40; i++) s.search('products', { q: '', filters: { color: Array.from({ length: i }, (_, k) => `c${k}`) } });
  assert.equal(documents.cache.size, before, 'the same statements for any number of filter values');
  for (let i = 1; i <= 200; i++) s.search('products', { q: '', filters: Object.fromEntries(Array.from({ length: (i % 20) + 1 }, (_, k) => [`k${k}_${i}`, ['v']])) });
  assert.ok(documents.cache.size <= 128, `cache stays bounded (${documents.cache.size})`);
  assert.deepEqual(s.search('products', { q: '', filters: { color: ['red', 'blue'] } }).items.map((h) => h.id).sort(), ['p1', 'p2'], 'filters still apply');
});

test('suggestions and type-ahead: words in any order, and a Turkish suffix half typed loses nothing', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'p' }, 'console');
  s.upsert('p', PRODUCTS, 'indexer');
  for (const q of ['kırmızı elb', 'elbise kır', 'yazlık kırmızı']) assert.deepEqual(s.suggest('p', q).map((x) => x.title), ['Kırmızı Yazlık Elbise'], q);
  assert.deepEqual(s.suggest('p', 'elbise olmayan'), [], 'every word has to be there');
  s.createIndex({ name: 'tr', language: 'tr' }, 'console');
  s.upsert('tr', [{ id: 'k', title: 'Kitaplar ve defterler' }, { id: 'o', title: 'Öğretmenlerimiz' }, { id: 'm', title: 'Kiraz' }], 'indexer');
  for (const [word, id] of [['kitaplar', 'k'], ['defterler', 'k'], ['öğretmenlerimiz', 'o']]) {
    for (let n = 3; n <= word.length; n++) {
      const typed = word.slice(0, n);
      assert.deepEqual([s.suggest('tr', typed).map((x) => x.id), s.search('tr', { q: typed }).items.map((x) => x.id), s.search('tr', { q: typed, typo: true }).query], [[id], [id], s.search('tr', { q: typed }).query], typed);
    }
  }
  assert.match(String(s.search('tr', { q: 'kitapl', highlight: true }).items[0].highlights?.title), /<mark>Kitaplar<.mark>/);
  assert.equal(s.search('tr', { q: 'kitapx' }).total, 0, 'only the beginning of a suffix is taken off');
});

test('a very long token does not hold the process up; repeated attribute values count once; decomposed text is highlighted', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'tr', language: 'tr' }, 'console');
  const started = performance.now();
  s.upsert('tr', [{ id: 'long', title: 't', body: 'ab'.repeat(30_000) }], 'indexer');
  assert.ok(performance.now() - started < 500, 'linear in the length of the token');
  s.upsert('tr', [{ id: 'dup', title: 'Çiçek'.normalize('NFD'), attrs: { color: ['zz', 'zz', 'zz'] } }], 'indexer');
  const r = s.search('tr', { q: 'çiçek', facets: ['color'], highlight: true });
  assert.deepEqual(r.facets.color, [{ value: 'zz', count: 1 }]);
  assert.match(JSON.stringify(r.items[0]).normalize('NFC'), /<mark>Çiçek<\/mark>/);
  assert.equal(s.search('tr', { q: '', filters: { constructor: ['gte:1'], toString: ['lte:1'] } }).total, 0, 'names of Object.prototype are plain attribute names');
});
