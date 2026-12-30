import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults, key roles and index scopes', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role, k.indexes]), [['console', 'readwrite', null], ['site', 'read', null], ['indexer', 'write', null], ['shop', 'readwrite', ['products', 'docs']], ['ops', 'admin', null]]);
  assert.deepEqual([c.maxBatch, c.maxDocBytes, c.maxPage, c.maxOffset, c.maxFacetValues, c.bodyLimit], [5, 65_536, 100, 10_000, 20, 8_388_608]);
  assert.ok(Object.isFrozen(c));
  assert.equal(c.ftsOptimizeHours, 0, 'scheduled optimize is off by default');
  assert.equal(Config.fromEnv(testEnv({ FTS_OPTIMIZE_HOURS: '24' })).ftsOptimizeHours, 24);
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ SEARCH_API_KEYS: '' }, /SEARCH_API_KEYS is required/);
  bad({ SEARCH_API_KEYS: 'a:short' }, /at least 32/);
  bad({ SEARCH_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  bad({ CONTENT_URL: 'http://content:3015', CONTENT_API_KEY: 'k'.repeat(40), ALLOW_INSECURE_URLS: '' }, /ALLOW_INSECURE_URLS/);
  assert.deepEqual(Config.fromEnv(testEnv({ SEARCH_API_KEYS: `ops:${'z'.repeat(40)}:admin` })).apiKeys.map((k) => k.role), ['admin'], 'admin is a role');
  bad({ SEARCH_API_KEYS: `a:${'a'.repeat(40)}:read:Bad Index` }, /invalid index/);
  bad({ MAX_BATCH: '0' }, />= 1/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
  bad({ FTS_OPTIMIZE_HOURS: '-1' }, /FTS_OPTIMIZE_HOURS/);
  bad({ FTS_OPTIMIZE_HOURS: '721' }, /FTS_OPTIMIZE_HOURS/);
  bad({ FTS_OPTIMIZE_HOURS: '1.5' }, /FTS_OPTIMIZE_HOURS/);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
