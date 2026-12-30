import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Signer } from '@atc-web/atc-service-core/http';
import { SearchError } from '../src/domain/errors.js';
import { ContentSync } from '../src/sync/content-sync.js';
import { READ_KEY, bearer, buildApp, testService } from './helpers.js';

const SECRET = 's'.repeat(40);
/** A stand-in for atc-content: releases of namespace "shop". */
function content() {
  /** @type {string[]} */ const asked = [];
  const releases = {
    1: { keys: { 'cart.title': { description: 'Cart heading', values: { tr: 'Sepetiniz', en: 'Your cart' } }, 'cart.empty': { description: '', values: { tr: 'Sepetiniz boş', en: '' } } } },
    2: { keys: { 'cart.title': { description: 'Cart heading', values: { tr: 'Alışveriş sepetiniz', en: 'Shopping cart' } } } },
  };
  const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
    const u = new URL(String(url));
    asked.push(`${u.pathname}${u.search} ${new Headers(init?.headers).get('authorization')}`);
    if (u.pathname === '/v1/namespaces/shop/releases') return Response.json({ items: [{ number: 2 }], nextBefore: null });
    const m = /^\/v1\/namespaces\/shop\/releases\/(\d+)$/.exec(u.pathname);
    if (m && /** @type {any} */ (releases)[m[1]]) return Response.json({ release: { number: Number(m[1]), createdAt: '2026-09-17T09:58:00.000Z', content: { defaultLocale: 'tr', locales: [], ...(/** @type {any} */ (releases)[m[1]]) } } });
    return Response.json({ error: { code: 'NAMESPACE_NOT_FOUND', message: 'no such namespace' } }, { status: 404 });
  });
  return { asked, fetchImpl };
}

test('content sync: a release becomes one document per key and locale, replacing the previous one; Turkish stemming on', async () => {
  const { service } = testService();
  const c = content();
  const sync = new ContentSync({ service, target: { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: 'tr' }, hookSecret: SECRET, fetch: c.fetchImpl });
  const first = await sync.sync('shop', 1);
  assert.deepEqual(first, { index: 'content-shop', release: 1, removed: 0, indexed: 3 }, 'empty values are skipped');
  assert.equal(service.getIndex('content-shop').language, 'tr');
  assert.deepEqual(service.search('content-shop', { q: 'sepet', filters: { locale: ['tr'] } }).items.map((h) => h.id).sort(), ['tr:cart.empty', 'tr:cart.title'], 'stemmed: "sepet" finds "Sepetiniz"');
  const doc = service.getDocument('content-shop', 'tr:cart.title');
  assert.deepEqual([doc.title, doc.body, JSON.parse(doc.attrs).key], ['Sepetiniz', 'Cart heading', 'cart.title']);
  const latest = await sync.sync('shop');
  assert.deepEqual([latest.release, latest.removed, latest.indexed], [2, 3, 2], 'no number: the newest release; the index holds only that release');
  assert.match(c.asked[0], /Bearer k{40}$/);
  await assert.rejects(sync.sync('nope'), (e) => e instanceof SearchError && e.code === 'NAMESPACE_NOT_FOUND');
  assert.deepEqual(sync.counts, { ok: 2, failed: 1, ignored: 0 });
});

test('content sync hook: signed deliveries of release events sync, others are ignored, bad signatures refused', async () => {
  const { service } = testService();
  const sync = new ContentSync({ service, target: { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: 'none' }, hookSecret: SECRET, fetch: content().fetchImpl });
  const body = JSON.stringify({ id: 'evt_1', type: 'content.release.published', source: 'atc-content', data: { namespace: 'shop', release: 1 } });
  const scope = { method: 'POST', path: '/v1/hooks/webhook-out' };
  const sig = Signer.sign(body, Math.floor(Date.now() / 1000), [SECRET], scope);
  assert.deepEqual(await sync.receive(body, sig, scope), { outcome: 'synced', index: 'content-shop', release: 1, removed: 0, indexed: 3 });
  const other = JSON.stringify({ type: 'flag.changed', data: {} });
  assert.deepEqual(await sync.receive(other, Signer.sign(other, Math.floor(Date.now() / 1000), [SECRET], scope), scope), { outcome: 'ignored' });
  await assert.rejects(sync.receive(body, sig.replace(/.$/, (c) => (c === '0' ? '1' : '0')), scope), (e) => e instanceof SearchError && e.code === 'INVALID_SIGNATURE');
  const off = new ContentSync({ service, target: { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: 'none' }, hookSecret: null });
  await assert.rejects(sync.receive(body, sig, { method: 'POST', path: '/v1/other' }), (e) => e instanceof SearchError && e.code === 'INVALID_SIGNATURE', 'a signature captured for one path does not open another');
  await assert.rejects(off.receive(body, sig, scope), (e) => e instanceof SearchError && e.code === 'HOOK_DISABLED');
});

test('content sync: concurrent syncs of one namespace never interleave and an older release never overwrites a newer one; bad shapes and oversized bodies are UPSTREAM_FAILED', async () => {
  const { service } = testService();
  const target = { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: /** @type {'none'} */ ('none') };
  const sync = new ContentSync({ service, target, hookSecret: null, fetch: content().fetchImpl });
  const [newer, older] = await Promise.all([sync.sync('shop', 2), sync.sync('shop', 1)]);
  assert.deepEqual([newer.release, newer.indexed], [2, 2]);
  assert.deepEqual(older, { index: 'content-shop', release: 1, removed: 0, indexed: 0, skipped: true, mirrored: 2 }, 'the release that arrived second but is older is skipped');
  assert.equal(service.search('content-shop', { q: '' }).total, 2, 'the index holds release 2');
  assert.equal(sync.counts.ignored, 1);
  assert.match(String(service.indexes.get('content-shop')?.description), /release 2/);
  const again = await sync.sync('shop', 2);
  assert.deepEqual([again.release, again.indexed], [2, 2], 'the same release syncs again (a repair), only older ones are skipped');

  const odd = /** @type {typeof fetch} */ (async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/releases/7')) return Response.json({ release: { number: 7, content: { keys: 'not an object' } } });
    if (u.pathname.endsWith('/releases/8')) return Response.json({ release: { number: 8, content: { keys: { k: { values: { tr: 'x'.repeat(10) } } } } } }, { headers: { 'content-length': String(100 * 1024 * 1024) } });
    if (u.pathname.endsWith('/releases/9')) return Response.json({ release: { number: 9, content: { keys: { k: { values: { tr: 'büyük metin '.repeat(40) } } } } } });
    return Response.json({ items: [{ number: 9 }] });
  });
  const strict = new ContentSync({ service, target, hookSecret: null, fetch: odd, maxBytes: 200 });
  await assert.rejects(strict.sync('other', 7), (e) => e instanceof SearchError && e.code === 'UPSTREAM_FAILED' && /shape/.test(e.message));
  await assert.rejects(strict.sync('other', 8), (e) => e instanceof SearchError && e.code === 'UPSTREAM_FAILED' && /cap/.test(e.message), 'declared length over the cap');
  await assert.rejects(strict.sync('other', 9), (e) => e instanceof SearchError && e.code === 'UPSTREAM_FAILED' && /cap/.test(e.message), 'streamed body over the cap');
  assert.equal(service.indexes.get('content-other'), undefined, 'nothing was indexed');
});

test('content sync: the mirrored release, its time and the lag from publication are recorded on the index; ordering uses them, not the description', async () => {
  const { service } = testService();
  const target = { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: /** @type {'none'} */ ('none') };
  const sync = new ContentSync({ service, target, hookSecret: null, fetch: content().fetchImpl });
  await sync.sync('shop', 2);
  const row = /** @type {import('../src/types.js').IndexRow} */ (service.indexes.get('content-shop'));
  assert.equal(row.sync_release, 2);
  assert.equal(row.sync_published_at, Date.parse('2026-09-17T09:58:00.000Z'));
  assert.ok(Number(row.synced_at) > Number(row.sync_published_at));
  service.updateIndex('content-shop', { description: 'renamed by an operator' });
  const older = await sync.sync('shop', 1);
  assert.equal(older.skipped, true, 'a description edit does not reopen the index to older releases');
  assert.equal(service.indexes.get('content-shop')?.sync_release, 2);
});

test('content sync: a key whose id would pass 200 characters, or a release number that is not a positive integer, is UPSTREAM_FAILED (no silent truncation)', async () => {
  const { service } = testService();
  const target = { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: /** @type {'none'} */ ('none') };
  const odd = /** @type {typeof fetch} */ (async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/namespaces/long/releases/1') return Response.json({ release: { number: 1, content: { keys: { ['k'.repeat(198)]: { values: { tr: 'metin' } } } } } });
    if (u.pathname === '/v1/namespaces/weird/releases') return Response.json({ items: [{ number: '3/../../admin' }] });
    if (u.pathname === '/v1/namespaces/zero/releases') return Response.json({ items: [{ number: 0 }] });
    return Response.json({ items: [] });
  });
  const sync = new ContentSync({ service, target, hookSecret: null, fetch: odd });
  await assert.rejects(sync.sync('long', 1), (e) => e instanceof SearchError && e.code === 'UPSTREAM_FAILED' && /over 200/.test(e.message));
  await assert.rejects(sync.sync('weird'), (e) => e instanceof SearchError && e.code === 'UPSTREAM_FAILED' && /positive integer/.test(e.message), 'never put into the next request path');
  await assert.rejects(sync.sync('zero'), (e) => e instanceof SearchError && e.code === 'UPSTREAM_FAILED');
  await assert.rejects(sync.sync('empty'), (e) => e instanceof SearchError && e.code === 'INVALID_QUERY' && /no published release/.test(e.message));
  assert.equal(service.indexes.get('content-long'), undefined);
});

test('API: GET index, /v1/stats and /metrics expose the sync state and lag of content-synced indexes only', async (t) => {
  const { app, service } = await buildApp();
  t.after(() => app.close());
  service.createIndex({ name: 'products' }, 'console');
  service.replaceIndex('content-shop', [{ id: 'tr:a', title: 'Sepet' }], 'atc-content', { description: 'Published content of "shop", release 4 (atc-content)', facets: ['locale'], language: 'none' }, { release: 4, publishedAt: Date.parse('2026-09-17T09:59:30.000Z') });
  let res = await app.inject({ url: '/v1/indexes/content-shop', headers: bearer(READ_KEY) });
  const sync = JSON.parse(res.body).index.sync;
  assert.equal(sync.release, 4);
  assert.equal(typeof sync.syncedAt, 'string');
  assert.equal(sync.lagSeconds, Math.round((Date.parse(sync.syncedAt) - Date.parse('2026-09-17T09:59:30.000Z')) / 1000));
  res = await app.inject({ url: '/v1/stats', headers: bearer(READ_KEY) });
  const items = JSON.parse(res.body).items;
  assert.deepEqual(items.map((/** @type {any} */ i) => [i.name, i.sync?.release ?? null]), [['content-shop', 4], ['products', null]]);
  const metrics = (await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body;
  assert.match(metrics, new RegExp(`search_sync_lag_seconds\\{index="content-shop"\\} ${sync.lagSeconds}\\n`));
  assert.doesNotMatch(metrics, /search_sync_lag_seconds\{index="products"\}/);
  service.replaceIndex('content-shop', [], 'atc-content', { description: 'x', facets: [], language: 'none' }, { release: 5, publishedAt: null });
  res = await app.inject({ url: '/v1/indexes/content-shop', headers: bearer(READ_KEY) });
  assert.deepEqual([JSON.parse(res.body).index.sync.release, JSON.parse(res.body).index.sync.lagSeconds], [5, null], 'no publication time upstream: lag unknown');
});

/** A stand-in for atc-content whose namespace "shop" can be deleted and created again. */
class RecreatableContent {
  /** @type {Record<string, unknown>[]} Contents of release 1, 2, ... */
  releases = [];

  /** @param {Record<string, string>} strings */
  publish(strings) {
    this.releases.push({ keys: Object.fromEntries(Object.entries(strings).map(([k, tr]) => [k, { description: '', values: { tr } }])) });
  }

  fetch = /** @type {typeof fetch} */ (async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname.endsWith('/releases')) return Response.json({ items: this.releases.length ? [{ number: this.releases.length }] : [] });
    const number = Number(pathname.split('/').at(-1));
    const content = this.releases[number - 1];
    return content ? Response.json({ release: { number, content } }) : Response.json({ error: { code: 'RELEASE_NOT_FOUND', message: 'gone' } }, { status: 404 });
  });
}

test('content sync: a namespace deleted and created again replaces the old strings, on demand and by event', async () => {
  const target = { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: /** @type {'none'} */ ('none') };
  for (const release of [undefined, 1]) {
    const { service } = testService();
    const upstream = new RecreatableContent();
    const sync = new ContentSync({ service, target, hookSecret: null, fetch: upstream.fetch });
    for (const text of ['old one', 'old two', 'old three']) upstream.publish({ a: text });
    await sync.sync('shop');
    assert.equal((await sync.sync('shop', 2)).skipped, true, 'a late delivery of the same namespace is still skipped');
    upstream.releases = [];
    upstream.publish({ a: 'new text' });
    const r = await sync.sync('shop', release);
    assert.deepEqual(r, { index: 'content-shop', release: 1, removed: 1, indexed: 1 });
    assert.equal(service.getDocument('content-shop', 'tr:a').title, 'new text');
    assert.equal(service.getIndex('content-shop').sync_release, 1);
    upstream.publish({ a: 'newer text' });
    assert.equal((await sync.sync('shop', 2)).release, 2, 'and follows the new namespace from there');
  }
});

test('content sync: a text over MAX_DOC_BYTES is left out and reported, the others are indexed', async (t) => {
  const upstream = new RecreatableContent();
  upstream.publish({ small: 'küçük', huge: 'x'.repeat(70_000), last: 'son' });
  const { app, service, contentSync } = await (async () => {
    const wired = testService();
    const target = { url: 'http://content.test', apiKey: 'k'.repeat(40), timeoutMs: 1000, prefix: 'content-', language: /** @type {'none'} */ ('none') };
    const contentSync = new ContentSync({ service: wired.service, target, hookSecret: null, fetch: upstream.fetch });
    const built = await buildApp(undefined, { service: wired.service, contentSync });
    return { ...built, service: wired.service, contentSync };
  })();
  t.after(() => app.close());
  assert.deepEqual(await contentSync.sync('shop'), { index: 'content-shop', release: 1, removed: 0, indexed: 2, oversizedCount: 1, oversized: ['tr:huge'] });
  assert.deepEqual(service.browse('content-shop', {}).items.map((d) => d.id).sort(), ['tr:last', 'tr:small']);
  const metrics = (await app.inject({ url: '/metrics', headers: bearer(READ_KEY) })).body;
  assert.match(metrics, /^search_content_sync_oversized_total 1$/m);
  assert.throws(() => service.upsert('content-shop', [{ id: 'x', title: 'x'.repeat(70_000) }], 'console'), { code: 'DOCUMENT_TOO_LARGE' }, 'a direct write is still refused');
});
