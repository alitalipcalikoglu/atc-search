import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PRODUCTS, READ_KEY, RW_KEY, SHOP_KEY, WRITE_KEY, bearer, buildApp } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const SEARCH_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('API: probes, auth, roles and index scoping', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/ready' })).statusCode, 200);
  const spec = await app.inject({ url: '/openapi.yaml' });
  assert.equal(spec.body, readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8'));
  assert.match(String(spec.headers['content-type']), /^text\/yaml/);
  assert.equal((await app.inject({ url: '/v1/indexes' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/v1/indexes', headers: bearer(WRITE_KEY) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(READ_KEY), payload: { name: 'a' } })).statusCode, 403);
  const idem = { ...bearer(WRITE_KEY), 'idempotency-key': 'create-products-1' };
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes', headers: idem, payload: { name: 'products' } })).statusCode, 201);
  const again = await app.inject({ method: 'POST', url: '/v1/indexes', headers: idem, payload: { name: 'products' } });
  assert.deepEqual([again.statusCode, again.headers['idempotent-replayed']], [201, 'true'], 'a repeated create replays instead of 409');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'internal' } })).statusCode, 201);
  let res = await app.inject({ url: '/v1/indexes', headers: bearer(SHOP_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ i) => i.name), ['products'], 'scoped key sees only its indexes');
  res = await app.inject({ url: '/v1/indexes/internal/search?q=x', headers: bearer(SHOP_KEY) });
  assert.equal(res.statusCode, 403);
  assert.match(json(res).error.message, /no access to index "internal"/);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(SHOP_KEY), payload: { name: 'other' } })).statusCode, 403, 'scoped key cannot create outside its scope');
  assert.equal((await app.inject({ url: '/metrics', headers: bearer(WRITE_KEY) })).statusCode, 403);
});

test('API: info', async (t) => {
  const { app } = await buildApp(undefined, { version: SEARCH_VERSION });
  t.after(() => app.close());
  const res = await app.inject({ url: '/v1/info' });
  assert.equal(res.statusCode, 200);
  const body = json(res);
  assert.deepEqual(
    { service: body.service, version: body.version, apiVersion: body.apiVersion, capabilities: body.capabilities },
    { service: 'atc-search', version: SEARCH_VERSION, apiVersion: 'v1', capabilities: ['bm25-ranking', 'facets', 'highlights', 'suggestions', 'turkish-stemming', 'synonyms', 'stopwords', 'typo-tolerance', 'field-queries', 'numeric-filters', 'keyset-browse', 'fts-maintenance'] },
  );
  assert.equal(typeof body.schemaVersion, 'number');
  assert.equal(typeof body.serviceCore, 'string');
});

test('API: index lifecycle, bulk indexing, documents, search GET and POST, facets, suggest, stats, metrics', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  let res = await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'products', description: 'Catalogue', weights: { title: 8 }, facets: ['color', 'brand', 'tags'] } });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.headers.location, '/v1/indexes/products');
  assert.deepEqual([json(res).index.documents, json(res).index.weights, json(res).index.createdBy], [0, { title: 8, body: 1, tags: 3 }, 'indexer']);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'Bad Name' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'products' } })).statusCode, 409);

  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: PRODUCTS } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(json(res), { created: 4, updated: 0 });
  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: [{ id: 'p9', title: 'x', extra: 1 }] } });
  assert.equal(res.statusCode, 400, 'unknown document field');
  res = await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: [{ id: 'p9', title: ' ' }] } });
  assert.equal(json(res).error.code, 'INVALID_DOCUMENT');
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(READ_KEY), payload: { documents: PRODUCTS } })).statusCode, 403);

  res = await app.inject({ url: '/v1/indexes/products', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).index.documents, typeof json(res).index.lastIndexedAt], [4, 'string']);
  res = await app.inject({ url: '/v1/indexes/products/documents/p1', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).document.title, json(res).document.attrs.sizes, json(res).document.source], ['Kırmızı Yazlık Elbise', ['S', 'M', 'L'], 'indexer']);
  res = await app.inject({ url: '/v1/indexes/products/documents?limit=2', headers: bearer(READ_KEY) });
  res = await app.inject({ url: `/v1/indexes/products/documents?limit=2&cursor=${json(res).nextCursor}`, headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).total, json(res).items.map((/** @type {any} */ d) => d.id), json(res).nextCursor], [4, ['p2', 'p1'], null]);

  res = await app.inject({ url: '/v1/indexes/products/search?q=k%C4%B1rm%C4%B1z%C4%B1&highlight=true&facets=color,brand&filter.inStock=true&limit=10', headers: bearer(READ_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  let r = json(res);
  assert.deepEqual([r.total, r.items.map((/** @type {any} */ h) => h.id), r.query], [1, ['p1'], '"kirmizi"*']);
  assert.equal(r.items[0].highlights.title, '<mark>Kırmızı</mark> Yazlık Elbise');
  assert.deepEqual(r.facets, { color: [{ value: 'red', count: 1 }], brand: [{ value: 'Mavi', count: 1 }] });
  res = await app.inject({ method: 'POST', url: '/v1/indexes/products/search', headers: bearer(READ_KEY), payload: { q: '', filters: { color: ['blue', 'black'] }, facets: ['tags'], sort: 'oldest' } });
  r = json(res);
  assert.deepEqual([r.items.map((/** @type {any} */ h) => h.id), r.facets.tags], [['p2', 'p3'], [{ value: 'ceket', count: 1 }, { value: 'kış', count: 1 }, { value: 'pantolon', count: 1 }]]);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes/products/search', headers: bearer(READ_KEY), payload: { q: 'x', cursor: Buffer.from('o:99999').toString('base64url') } })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/indexes/products/search?q=' + 'x'.repeat(600), headers: bearer(READ_KEY) })).statusCode, 400);
  res = await app.inject({ url: '/v1/indexes/products/suggest?q=ma', headers: bearer(READ_KEY) });
  assert.deepEqual(json(res).items.map((/** @type {any} */ x) => x.id), ['p2']);

  res = await app.inject({ method: 'PATCH', url: '/v1/indexes/products', headers: bearer(WRITE_KEY), payload: { facets: ['brand'] } });
  assert.deepEqual(json(res).index.facets, ['brand']);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/indexes/products/documents/p4', headers: bearer(WRITE_KEY) })).statusCode, 204);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/indexes/products/documents/p4', headers: bearer(WRITE_KEY) })).statusCode, 404);
  res = await app.inject({ url: '/v1/stats', headers: bearer(READ_KEY) });
  assert.deepEqual([json(res).indexes, json(res).documents, json(res).searchesSinceStart, json(res).items[0].name, json(res).nextCursor], [1, 3, 2, 'products', null], 'browsing is not a search');
  const metrics = await app.inject({ url: '/metrics', headers: bearer(READ_KEY) });
  assert.match(metrics.body, /^audit_forward_refused_status 0$/m);
  assert.match(metrics.body, /search_documents\{index="products"\} 3\n/);
  assert.match(metrics.body, /search_queries_total\{index="products"\} 2\n/);
  assert.deepEqual(json(await app.inject({ method: 'POST', url: '/v1/indexes/products/clear', headers: { ...bearer(WRITE_KEY), 'content-type': 'application/json' } })), { removed: 3 });
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/indexes/products', headers: bearer(WRITE_KEY) })).statusCode, 204);
  assert.equal((await app.inject({ url: '/v1/indexes/products', headers: bearer(READ_KEY) })).statusCode, 404);
  assert.equal((await app.inject({ url: '/v1/indexes/products/search?q=a', headers: bearer(RW_KEY) })).statusCode, 404);
});

test('API: content sync routes answer 503 while CONTENT_URL is not set; the hook needs no API key', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const manual = await app.inject({ method: 'POST', url: '/v1/sync/content/shop', headers: bearer(WRITE_KEY) });
  assert.deepEqual([manual.statusCode, json(manual).error.code], [503, 'SYNC_DISABLED']);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/sync/content/shop', headers: bearer(READ_KEY) })).statusCode, 403);
  const hook = await app.inject({ method: 'POST', url: '/v1/hooks/webhook-out', payload: '{}', headers: { 'content-type': 'application/json' } });
  assert.deepEqual([hook.statusCode, json(hook).error.code], [503, 'SYNC_DISABLED']);
});

test('API: ids of the full length and script are reachable and browsable; the metrics need a key without index scopes', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const create = (/** @type {string} */ url, /** @type {any} */ payload) => app.inject({ method: 'POST', url, headers: bearer(RW_KEY), payload });
  await create('/v1/indexes', { name: 'products' });
  const put = (/** @type {string} */ id) => app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(RW_KEY), payload: { documents: [{ id, title: 'x' }] } });
  assert.deepEqual([(await put('.')).statusCode, (await put('..')).statusCode], [400, 400], 'a client would turn DELETE …/documents/.. into a delete of the index');
  const ids = ['a'.repeat(200), 'ş'.repeat(200), '漢'.repeat(200), '😀'.repeat(100)];
  assert.equal((await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(RW_KEY), payload: { documents: ids.map((id) => ({ id, title: 'x' })) } })).statusCode, 200);
  for (const id of ids) assert.equal((await app.inject({ url: `/v1/indexes/products/documents/${encodeURIComponent(id)}`, headers: bearer(READ_KEY) })).statusCode, 200, id.slice(0, 2));
  /** @type {string[]} */ const seen = [];
  for (let cursor = ''; ;) {
    const res = await app.inject({ url: `/v1/indexes/products/documents?limit=1${cursor && `&cursor=${cursor}`}`, headers: bearer(READ_KEY) });
    assert.equal(res.statusCode, 200, res.body);
    seen.push(json(res).items[0].id);
    cursor = json(res).nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen.sort(), [...ids].sort());
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/indexes/products/documents/${encodeURIComponent(ids[2])}`, headers: bearer(RW_KEY) })).statusCode < 300, true);
  const scoped = await app.inject({ url: '/metrics', headers: bearer(SHOP_KEY) });
  assert.deepEqual([scoped.statusCode, json(scoped).error.code], [403, 'FORBIDDEN']);
});
