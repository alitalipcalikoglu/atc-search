import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cursor, CursorError } from '@atc-web/atc-service-core/pagination';
import { SearchError } from '../src/domain/errors.js';
import { Filters } from '../src/domain/filters.js';
import { PRODUCTS, READ_KEY, WRITE_KEY, bearer, buildApp, testService } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const invalid = (/** @type {unknown} */ e) => e instanceof SearchError && e.code === 'INVALID_QUERY';

test('Filters: ranges parse, intersect per key and sit next to equality values', () => {
  const max = Number.MAX_VALUE;
  assert.deepEqual(Filters.parse({ price: ['gte:10'] }), { eq: {}, ranges: { price: { lo: 10, loInc: true, hi: max, hiInc: true } } });
  assert.deepEqual(Filters.parse({ price: ['gt:10', 'lt:100.5'] }).ranges.price, { lo: 10, loInc: false, hi: 100.5, hiInc: false });
  assert.deepEqual(Filters.parse({ price: ['between:10,20', 'gte:15'] }).ranges.price, { lo: 15, loInc: true, hi: 20, hiInc: true }, 'intersection');
  assert.deepEqual(Filters.parse({ price: ['gte:10', 'gt:10'] }).ranges.price.loInc, false, 'equal bounds: the strict one wins');
  assert.deepEqual(Filters.parse({ price: ['lte:-1e3'] }).ranges.price.hi, -1000);
  assert.deepEqual(Filters.parse({ brand: ['Mavi', 'Koton'], price: ['lte:500'] }).eq, { brand: ['Mavi', 'Koton'] });
  for (const bad of ['gte:', 'gte:abc', 'between:1', 'between:1,2,3', 'between:5,1', 'lt:Infinity', 'gt:0x10', 'lte:1e999']) assert.throws(() => Filters.parse({ price: [bad] }), invalid, bad);
  assert.throws(() => Filters.parse({ 'bad key': ['x'] }), invalid);
  assert.throws(() => Filters.parse({ k: Array.from({ length: 51 }, (_, i) => `v${i}`) }), invalid);
});

test('Filters.fromQuery: one parameter is comma-split unless it is a range; a repeated parameter keeps each value whole', () => {
  assert.deepEqual(Filters.fromQuery({ q: 'x', 'filter.color': 'red,blue', 'filter.price': 'between:10,20', 'filter.size': ['M,L', 'XL'] }), { color: ['red', 'blue'], price: ['between:10,20'], size: ['M,L', 'XL'] });
});

test('SearchService: numeric range filters on number attributes (arrays included), combined with equality filters and full-text', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', [...PRODUCTS, { id: 'p5', title: 'Çorap seti', attrs: { price: [49, 99], brand: 'Mavi', priceText: '150' } }], 'indexer');
  const ids = (/** @type {Record<string, string[]>} */ filters, q = '') => s.search('products', { q, filters }).items.map((h) => h.id).sort();
  assert.deepEqual(ids({ price: ['gte:499'] }), ['p1', 'p2', 'p3']);
  assert.deepEqual(ids({ price: ['gt:499'] }), ['p2', 'p3']);
  assert.deepEqual(ids({ price: ['lt:80'] }), ['p4', 'p5'], 'one array element inside the range is enough');
  assert.deepEqual(ids({ price: ['between:80,900'] }), ['p1', 'p2', 'p5']);
  assert.deepEqual(ids({ price: ['lte:900'], brand: ['Mavi'] }), ['p1', 'p2', 'p5'], 'range AND equality on another key');
  assert.deepEqual(ids({ price: ['lte:900', 'gte:100'], brand: ['Mavi'] }), ['p1', 'p2']);
  assert.deepEqual(ids({ price: ['lte:900'] }, 'elbise'), ['p1', 'p4'], 'with a full-text query');
  assert.deepEqual(ids({ priceText: ['gte:100'] }), [], 'strings that look like numbers are not numbers');
  assert.deepEqual(ids({ priceText: ['150'] }), ['p5'], 'they still filter by equality');
  assert.deepEqual(ids({ price: ['499'] }), ['p1'], 'numbers still filter by equality as strings');
  const facets = s.search('products', { q: '', filters: { price: ['lt:500'] }, facets: ['brand'] }).facets.brand;
  assert.deepEqual(facets, [{ value: 'Mavi', count: 2 }, { value: 'IKEA', count: 1 }], 'facets count the range-filtered set');
  s.upsert('products', [{ ...PRODUCTS[3], attrs: { price: 2 } }], 'indexer');
  assert.deepEqual(ids({ price: ['gte:79', 'lte:79'] }), [], 'an update replaces the number rows');
  s.removeDocument('products', 'p5');
  assert.deepEqual(ids({ price: ['lt:100'] }), ['p4']);
});

test('SearchService: keyset browse over (updated_at, id), stable under writes, opaque cursor, INVALID_CURSOR', () => {
  const { service: s } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', PRODUCTS, 'indexer'); // one batch: every document has the same updated_at, so the id breaks the tie
  const p1 = s.browse('products', { limit: 3 });
  assert.deepEqual([p1.items.map((d) => d.id), p1.total], [['p4', 'p3', 'p2'], 4]);
  s.upsert('products', [{ id: 'p0', title: 'Yeni' }], 'indexer');
  const p2 = s.browse('products', { limit: 3, cursor: String(p1.nextCursor) });
  assert.deepEqual([p2.items.map((d) => d.id), p2.nextCursor], [['p1'], null], 'a document written meanwhile does not shift the next page');
  assert.equal(s.browse('products', {}).items[0].id, 'p0');
  for (const bad of ['bogus!', Buffer.from('o:2').toString('base64url'), Buffer.from(JSON.stringify({ u: 'x', i: 'p1' })).toString('base64url'), Buffer.from(JSON.stringify({ u: 1, i: '' })).toString('base64url')]) {
    assert.throws(() => s.browse('products', { cursor: bad }), (e) => e instanceof CursorError && e.code === 'INVALID_CURSOR' && e.statusCode === 400, bad);
  }
  assert.equal(s.searches.get('products'), undefined, 'browsing is not counted as a search');
});

test('API: numeric filters and repeated filter params over GET, keyset browse with INVALID_CURSOR', async (t) => {
  const { app } = await buildApp({ MAX_BATCH: '50' });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'products' } });
  await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: [...PRODUCTS, { id: 'p6', title: 'Kemer', attrs: { size: 'M,L', price: 150 } }] } });
  const ids = async (/** @type {string} */ qs) => { const r = await app.inject({ url: `/v1/indexes/products/search?${qs}`, headers: bearer(READ_KEY) }); assert.equal(r.statusCode, 200, r.body); return json(r).items.map((/** @type {any} */ h) => h.id).sort(); };
  assert.deepEqual(await ids('filter.price=between:100,900'), ['p1', 'p2', 'p6']);
  assert.deepEqual(await ids('filter.price=gte:100&filter.price=lt:500'), ['p1', 'p6'], 'repeated range params intersect');
  assert.deepEqual(await ids('filter.price=gt:100&filter.brand=Mavi'), ['p1', 'p2']);
  assert.deepEqual(await ids('filter.size=M,L'), [], 'one parameter is comma-split: M or L');
  assert.deepEqual(await ids('filter.size=M,L&filter.size=XXL'), ['p6'], 'repeated: each value whole, so "M,L" matches');
  assert.deepEqual(await ids('filter.color=red,blue'), ['p1', 'p2']);
  let res = await app.inject({ url: '/v1/indexes/products/search?filter.price=gte:cheap', headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_QUERY']);
  res = await app.inject({ method: 'POST', url: '/v1/indexes/products/search', headers: bearer(READ_KEY), payload: { filters: { price: ['lte:100'] } } });
  assert.deepEqual(json(res).items.map((/** @type {any} */ h) => h.id), ['p4']);

  res = await app.inject({ url: '/v1/indexes/products/documents?limit=4', headers: bearer(READ_KEY) });
  const first = json(res);
  assert.deepEqual([first.items.length, first.total, typeof first.nextCursor], [4, 5, 'string']);
  res = await app.inject({ url: `/v1/indexes/products/documents?limit=4&cursor=${first.nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).items.length, json(res).nextCursor], [1, null]);
  assert.equal(new Set([...first.items, ...json(res).items].map((/** @type {any} */ d) => d.id)).size, 5, 'no document twice, none skipped');
  assert.ok(!('score' in first.items[0]));
  res = await app.inject({ url: `/v1/indexes/products/documents?cursor=${Buffer.from('o:2').toString('base64url')}`, headers: bearer(READ_KEY) });
  assert.deepEqual([res.statusCode, json(res).error.code], [400, 'INVALID_CURSOR'], 'an old offset cursor is refused');
});

test('SearchService: browse applies q (unranked, by id), filters and facets like search; a cursor continues only its own order', () => {
  const { service: s } = testService({ MAX_BATCH: '50' });
  s.createIndex({ name: 'products', facets: ['brand'] }, 'console');
  s.upsert('products', [...PRODUCTS, { id: 'p0', title: 'Kısa Elbise', tags: ['elbise'], attrs: { brand: 'Koton', price: 300 } }, { id: 'p9', title: 'Uzun Elbise', attrs: { brand: 'Mavi', price: 1200 } }], 'indexer');
  const matched = s.search('products', { q: 'elbise' }).items.map((d) => d.id);
  const all = s.browse('products', { q: 'elbise' });
  assert.deepEqual(all.items.map((d) => d.id), [...matched].sort(), 'the same documents as search, sorted by id instead of rank');
  assert.deepEqual([all.total, all.query], [matched.length, s.search('products', { q: 'elbise' }).query]);
  assert.ok(all.items.every((d) => !('score' in d)), 'unranked');
  const p1 = s.browse('products', { q: 'elbise', limit: 2 });
  const p2 = s.browse('products', { q: 'elbise', limit: 2, cursor: String(p1.nextCursor) });
  assert.deepEqual([...p1.items, ...p2.items].map((d) => d.id), all.items.map((d) => d.id), 'keyset pages by id, nothing twice or skipped');
  assert.deepEqual([all.items.length, p2.nextCursor], [4, null]);
  s.upsert('products', [{ id: 'p00', title: 'Elbise kemeri' }], 'indexer');
  assert.deepEqual(s.browse('products', { q: 'elbise', limit: 2, cursor: String(p1.nextCursor) }).items.map((d) => d.id), p2.items.map((d) => d.id), 'a document written before the cursor does not shift later pages');

  const filtered = s.browse('products', { q: 'elbise', filters: { brand: ['Mavi'], price: ['lt:1000'] }, facets: ['brand'] });
  assert.deepEqual(filtered.items.map((d) => d.id), ['p1'], 'filters AND with the match, ranges included');
  assert.deepEqual(filtered.facets, { brand: [{ value: 'Mavi', count: 1 }] }, 'facets count the filtered set');
  const noQ = s.browse('products', { filters: { brand: ['Mavi'] }, facets: ['brand'] });
  assert.deepEqual([noQ.items.map((d) => d.id).sort(), noQ.total, noQ.facets.brand], [['p1', 'p2', 'p9'], 3, [{ value: 'Mavi', count: 3 }]], 'without q: filters still apply, newest first');
  assert.deepEqual(s.browse('products', {}).facets, {}, 'no facets asked, none computed');

  const newest = String(s.browse('products', { limit: 1 }).nextCursor);
  const byId = String(p1.nextCursor);
  assert.throws(() => s.browse('products', { q: 'elbise', cursor: newest }), CursorError, 'a newest-first cursor does not continue a q browse');
  assert.throws(() => s.browse('products', { cursor: byId }), CursorError, 'nor the other way round');
  assert.throws(() => s.browse('products', { filters: { price: ['gte:x'] } }), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY');
  assert.equal(s.searches.get('products') ?? 0, 2, 'only the two search() calls are counted');
});

test('API: browse takes the search filter grammar (q, filter.<key>, facets); both routes refuse unknown parameters', async (t) => {
  const { app } = await buildApp({ MAX_BATCH: '50' });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'products' } });
  await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: PRODUCTS } });
  const browse = async (/** @type {string} */ qs) => { const r = await app.inject({ url: `/v1/indexes/products/documents?${qs}`, headers: bearer(READ_KEY) }); assert.equal(r.statusCode, 200, r.body); return json(r); };
  let r = await browse('q=elbise');
  assert.deepEqual(r.items.map((/** @type {any} */ d) => d.id), ['p1', 'p4']);
  r = await browse('q=elbise&filter.price=gte:100&facets=brand,color');
  assert.deepEqual([r.items.map((/** @type {any} */ d) => d.id), r.total, r.facets], [['p1'], 1, { brand: [{ value: 'Mavi', count: 1 }], color: [{ value: 'red', count: 1 }] }]);
  r = await browse('filter.color=red,blue&filter.color=black');
  assert.deepEqual(r.items.map((/** @type {any} */ d) => d.id).sort(), ['p3'], 'repeated: each value whole ("red,blue" is one literal value)');
  r = await browse('filter.color=red,blue');
  assert.deepEqual(r.items.map((/** @type {any} */ d) => d.id).sort(), ['p1', 'p2']);
  r = await browse('q=elbise&limit=1');
  const next = await browse(`q=elbise&limit=1&cursor=${r.nextCursor}`);
  assert.deepEqual([r.items[0].id, next.items[0].id, next.nextCursor], ['p1', 'p4', null]);
  for (const url of ['/v1/indexes/products/documents?sort=newest', '/v1/indexes/products/documents?filter.bad%20key=x', '/v1/indexes/products/search?unknown=1', '/v1/indexes/products/documents?highlight=true']) {
    const res = await app.inject({ url, headers: bearer(READ_KEY) });
    assert.deepEqual([res.statusCode, json(res).error.code], [400, 'VALIDATION_FAILED'], url);
  }
  const wrongOrder = await app.inject({ url: `/v1/indexes/products/documents?cursor=${Cursor.encode({ i: 'p1' })}`, headers: bearer(READ_KEY) });
  assert.deepEqual([wrongOrder.statusCode, json(wrongOrder).error.code], [400, 'INVALID_CURSOR']);
});
