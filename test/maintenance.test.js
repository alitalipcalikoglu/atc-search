import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Database } from '../src/db.js';
import { DocumentStore } from '../src/store/document-store.js';
import { OptimizeScheduler } from '../src/workers/optimize-scheduler.js';
import { ADMIN_KEY, PRODUCTS, RW_KEY, SHOP_KEY, WRITE_KEY, bearer, buildApp, testService } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);

test('SearchService: optimize merges the FTS b-trees and vacuums the trigram rows; integrity reports ok or corrupted', () => {
  const { service: s, db, documents } = testService();
  s.createIndex({ name: 'products' }, 'console');
  s.upsert('products', PRODUCTS, 'indexer');
  const counts = documents.termCounts('products');
  db.raw.prepare(`INSERT INTO index_terms (index_name, term, docs) VALUES ('products', 'ghost', 3)`).run();
  const r = s.optimize('products');
  assert.deepEqual([r.index, r.terms, r.trigrams, typeof r.durationMs], ['products', counts.terms, counts.trigrams, 'number'], 'a drifted term row is gone after the vacuum');
  assert.deepEqual(s.integrity('products'), { index: 'products', status: 'ok', message: null });
  assert.equal(s.search('products', { q: 'kirmizi' }).total, 2, 'search still works after optimize');
  assert.deepEqual(s.optimizeAll().indexes, 1);
  db.raw.exec(`DELETE FROM documents_fts_data WHERE id > 10`);
  const broken = s.integrity('products');
  assert.deepEqual([broken.status, typeof broken.message], ['corrupted', 'string']);
});

test('API: optimize and integrity need the admin role and are audited', async (t) => {
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const { app } = await buildApp(undefined, { audit });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/indexes', headers: bearer(WRITE_KEY), payload: { name: 'products' } });
  await app.inject({ method: 'PUT', url: '/v1/indexes/products/documents', headers: bearer(WRITE_KEY), payload: { documents: PRODUCTS.slice(0, 2) } });
  assert.equal((await app.inject({ method: 'POST', url: '/v1/indexes/products/optimize', headers: bearer(RW_KEY) })).statusCode, 403, 'readwrite is not admin');
  assert.equal((await app.inject({ url: '/v1/indexes/products/integrity', headers: bearer(SHOP_KEY) })).statusCode, 403);
  let res = await app.inject({ method: 'POST', url: '/v1/indexes/products/optimize', headers: bearer(ADMIN_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(json(res).index, 'products');
  assert.ok(json(res).terms > 0);
  res = await app.inject({ url: '/v1/indexes/products/integrity', headers: bearer(ADMIN_KEY) });
  assert.deepEqual(json(res), { index: 'products', status: 'ok', message: null });
  assert.equal((await app.inject({ url: '/v1/indexes/missing/integrity', headers: bearer(ADMIN_KEY) })).statusCode, 404);
  const events = audit.buffer.filter((e) => /optimize|integrity/.test(e.action)).map((e) => [e.action, e.outcome, e.meta && Object.keys(e.meta).sort().join(',')]);
  assert.deepEqual(events, [
    ['atc-search.index.optimize', 'denied', undefined],
    ['atc-search.index.integrity_check', 'denied', undefined],
    ['atc-search.index.optimize', 'success', 'durationMs,terms'],
    ['atc-search.index.integrity_check', 'success', 'status'],
  ]);
});

test('OptimizeScheduler: off at 0, runs on its interval, survives a failing run, audits each run, stops', () => {
  /** @type {{ fn: () => void, ms: number }[]} */ const timers = [];
  let cleared = 0;
  const set = /** @type {any} */ ((/** @type {() => void} */ fn, /** @type {number} */ ms) => { timers.push({ fn, ms }); return { unref() {} }; });
  const clear = /** @type {any} */ (() => { cleared++; });
  const logs = { info() {}, error() {} };
  /** @type {object[]} */ const recorded = [];
  const audit = { record: (/** @type {object} */ e) => { recorded.push(e); return true; } };
  new OptimizeScheduler({ service: { optimizeAll: () => ({ indexes: 0, durationMs: 0 }) }, hours: 0, logger: logs, setInterval: set, clearInterval: clear }).start();
  assert.equal(timers.length, 0);
  let fail = true;
  const sched = new OptimizeScheduler({ service: { optimizeAll: () => { if (fail) { fail = false; throw new Error('disk I/O error'); } return { indexes: 2, durationMs: 5 }; } }, hours: 6, logger: logs, audit, setInterval: set, clearInterval: clear });
  sched.start();
  sched.start();
  assert.deepEqual(timers.map((x) => x.ms), [6 * 3_600_000], 'one timer, hours to milliseconds');
  timers[0].fn();
  timers[0].fn();
  assert.deepEqual(sched.runs, { ok: 1, failed: 1 });
  assert.deepEqual(recorded, [{ action: 'atc-search.fts.optimize', outcome: 'success', actor: { type: 'system', id: 'optimize-scheduler' }, target: { type: 'fts', id: 'documents_fts' }, meta: { indexes: 2, durationMs: 5 } }]);
  sched.stop();
  sched.stop();
  assert.equal(cleared, 1);
});

test('migration 3: a v2 database gets terms and trigrams from its FTS rows, numeric attribute rows, and the release its content index mirrors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-mig-'));
  try {
    const path = join(dir, 'search.db');
    class V2 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 2); }
    const old = new V2(path);
    old.raw.exec(`
      INSERT INTO indexes (name, description, weights, created_by, created_at, updated_at) VALUES
        ('products', '', '{"title":5,"body":1,"tags":3}', 't', 1, 1),
        ('content-shop', 'Published content of "shop", release 12 (atc-content)', '{"title":5,"body":1,"tags":3}', 'atc-content', 1, 5000);
      INSERT INTO documents (rowid, index_name, id, title, body, tags, attrs, source, created_at, updated_at) VALUES
        (1, 'products', 'p1', 'Kırmızı Elbise', '', '[]', '{"price":499,"sizes":[36,38],"brand":"Mavi"}', 't', 1, 1),
        (2, 'products', 'p2', 'Mavi Kot', '', '[]', '{"price":89.5}', 't', 1, 1);
      INSERT INTO documents_fts (rowid, title, body, tags) VALUES (1, 'kirmizi elbise', '', ''), (2, 'mavi kot', '', '');
    `);
    old.close();
    const db = new Database(path);
    try {
      assert.equal(db.schemaVersion, Database.MIGRATIONS.length);
      const store = new DocumentStore(db);
      assert.deepEqual(store.termCounts('products'), { terms: 4, trigrams: 20 });
      assert.ok(store.knows('products', 'kirmizi', false));
      assert.deepEqual(store.closest('products', 'kirmzi'), ['kirmizi'], 'SQL-built trigrams match the ones the code computes');
      const nums = db.prepare(`SELECT doc_rowid, key, value FROM document_attrs_num ORDER BY doc_rowid, key, value`).all().map((r) => [r.doc_rowid, r.key, r.value]);
      assert.deepEqual(nums, [[1, 'price', 499], [1, 'sizes', 36], [1, 'sizes', 38], [2, 'price', 89.5]]);
      const row = /** @type {any} */ (db.prepare(`SELECT sync_release, synced_at, typo_tolerance, synonyms FROM indexes WHERE name = 'content-shop'`).get());
      assert.deepEqual([row.sync_release, row.synced_at, row.typo_tolerance, row.synonyms], [12, 5000, 0, '[]']);
      assert.equal(/** @type {any} */ (db.prepare(`SELECT sync_release FROM indexes WHERE name = 'products'`).get()).sync_release, null);
      const rebuilt = store.rebuildTerms('products', /** @type {any} */ ({ text: (/** @type {string} */ t) => t.toLowerCase().replace('ı', 'i') }));
      assert.deepEqual(rebuilt, { terms: 4, trigrams: 20 }, 'the code builds the same rows');
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
