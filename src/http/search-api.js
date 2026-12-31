import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, jsonParser, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { SearchError } from '../domain/errors.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { FilterGrammar } from './filter-grammar.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/** HTTP surface: index management and indexing (write role), search and suggestions (read role), FTS maintenance (admin role). */
export class SearchApi {
  static READY_CACHE_MS = 10_000;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/search-service.js').SearchService} deps.service
   * @param {import('../store/index-store.js').IndexStore} deps.indexes
   * @param {import('../store/document-store.js').DocumentStore} deps.documents
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('../sync/content-sync.js').ContentSync|null} [deps.contentSync]
   */
  constructor({ config, audit, service, indexes, documents, db, version, logger, contentSync = null }) {
    this.contentSync = contentSync;
    this.config = config;
    this.audit = audit;
    this.service = service;
    this.indexes = indexes;
    this.documents = documents;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: config.bodyLimit,
      // A document id is up to 200 characters of any script; the router measures the percent-encoded form, up to 12 characters per
      // code point. The default of 100 answered 414 for a long or non-Latin one.
      routerOptions: { maxParamLength: Schemas.docId.maxLength * 12 },
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    jsonParser(app);
    app.setErrorHandler(createErrorHandler(SearchError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: SearchApi.READY_CACHE_MS });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-search',
      version: this.version,
      capabilities: ['bm25-ranking', 'facets', 'highlights', 'suggestions', 'turkish-stemming', 'synonyms', 'stopwords', 'typo-tolerance', 'field-queries', 'numeric-filters', 'keyset-browse', 'fts-maintenance', ...(this.contentSync ? ['content-sync'] : [])],
      schemaVersion: this.db.schemaVersion,
    });
    await app.register((hooks) => this.#registerHooks(hooks));
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const admin = { preValidation: ApiKeyAuth.require('admin') };
    const name = (/** @type {FastifyRequest} */ r) => { const n = /** @type {{ name: string }} */ (r.params).name; ApiKeyAuth.assertIndex(r.apiKey, n); return n; };
    const docId = (/** @type {FastifyRequest} */ r) => /** @type {{ id: string }} */ (r.params).id;
    const query = (/** @type {FastifyRequest} */ r) => /** @type {Record<string, string|undefined>} */ (r.query);
    const visible = (/** @type {FastifyRequest} */ r) => { const scope = r.apiKey.indexes; return this.indexes.all().filter((i) => !scope || scope.includes(i.name)); };
    const view = (/** @type {import('../types.js').IndexRow} */ i, /** @type {Map<string, { documents: number, lastIndexedAt: number }>} */ counts) => Views.index(i, counts.get(i.name), s.searches.get(i.name));

    // ---- indexes
    api.post('/indexes', { config: { idempotent: true, audit: AuditClient.route('atc-search.index.create', (_r, b) => ({ type: 'index', id: b.index.name })) }, ...write, schema: { body: Schemas.createIndex } }, async (request, reply) => {
      const b = /** @type {{ name: string }} */ (request.body);
      ApiKeyAuth.assertIndex(request.apiKey, b.name);
      const row = s.createIndex(/** @type {any} */ (b), request.apiKey.id);
      reply.header('location', `/v1/indexes/${row.name}`);
      return reply.code(201).send({ index: view(row, this.indexes.counts()) });
    });
    api.get('/indexes', read, async (request) => { const counts = this.indexes.counts(); return { items: visible(request).map((i) => view(i, counts)), nextCursor: null }; });
    api.get('/indexes/:name', { ...read, schema: { params: Schemas.nameParams } }, async (request) => ({ index: view(s.getIndex(name(request)), this.indexes.counts()) }));
    api.patch('/indexes/:name', { config: { audit: AuditClient.route('atc-search.index.update', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (r) => ({ fields: Object.keys(/** @type {object} */ (r.body ?? {})).sort() })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.patchIndex } }, async (request) => ({ index: view(s.updateIndex(name(request), /** @type {any} */ (request.body)), this.indexes.counts()) }));
    api.delete('/indexes/:name', { config: { audit: AuditClient.route('atc-search.index.delete', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.nameParams } }, async (request, reply) => { s.removeIndex(name(request)); return reply.code(204).send(); });
    api.put('/indexes/:name/synonyms', { config: { audit: AuditClient.route('atc-search.synonyms.update', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ groups: b?.index?.synonyms?.length })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.synonyms } }, async (request) => ({ index: view(s.setSynonyms(name(request), /** @type {{ groups: unknown }} */ (request.body).groups), this.indexes.counts()) }));
    api.put('/indexes/:name/stopwords', { config: { audit: AuditClient.route('atc-search.stopwords.update', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ words: b?.index?.stopwords?.length })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.stopwords } }, async (request) => ({ index: view(s.setStopwords(name(request), /** @type {{ words: unknown }} */ (request.body).words), this.indexes.counts()) }));
    // ---- maintenance (admin): the full-text table is shared by every index, see SearchService.optimize
    api.post('/indexes/:name/optimize', { config: { audit: AuditClient.route('atc-search.index.optimize', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ terms: b?.terms, durationMs: b?.durationMs })) }, ...admin, schema: { params: Schemas.nameParams } }, async (request) => s.optimize(name(request)));
    api.get('/indexes/:name/integrity', { config: { audit: AuditClient.route('atc-search.index.integrity_check', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ status: b?.status })) }, ...admin, schema: { params: Schemas.nameParams } }, async (request) => s.integrity(name(request)));
    api.post('/indexes/:name/clear', { config: { idempotent: true, audit: AuditClient.route('atc-search.index.clear', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ removed: b?.removed })) }, ...write, schema: { params: Schemas.nameParams } }, async (request) => ({ removed: s.clearIndex(name(request)) }));

    // ---- documents
    api.put('/indexes/:name/documents', { config: { audit: AuditClient.route('atc-search.documents.upsert', (r) => ({ type: 'index', id: /** @type {any} */ (r.params).name }), (_r, b) => ({ created: b?.created, updated: b?.updated })) }, ...write, schema: { params: Schemas.nameParams, body: Schemas.upsert } }, async (request) => s.upsert(name(request), /** @type {{ documents: any[] }} */ (request.body).documents, request.apiKey.id));
    api.get('/indexes/:name/documents', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.browseQuery } }, async (request) => {
      const raw = /** @type {Record<string, string|string[]|undefined>} */ (request.query);
      const q = query(request);
      return s.browse(name(request), { ...FilterGrammar.read(raw), limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor });
    });
    api.get('/indexes/:name/documents/:id', { ...read, schema: { params: Schemas.docParams } }, async (request) => ({ document: Views.document(s.getDocument(name(request), docId(request))) }));
    api.delete('/indexes/:name/documents/:id', { config: { audit: AuditClient.route('atc-search.document.delete', (r) => ({ type: 'document', id: /** @type {any} */ (r.params).id }), (r) => ({ index: /** @type {any} */ (r.params).name })) }, ...write, schema: { params: Schemas.docParams } }, async (request, reply) => { s.removeDocument(name(request), docId(request)); return reply.code(204).send(); });

    // ---- search
    api.get('/indexes/:name/search', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.searchQuery } }, async (request) => {
      const raw = /** @type {Record<string, string|string[]|undefined>} */ (request.query);
      const q = query(request);
      return s.search(name(request), { ...FilterGrammar.read(raw), limit: q.limit ? Number(q.limit) : undefined, cursor: q.cursor, highlight: q.highlight === 'true', typo: q.typo === undefined ? undefined : q.typo === 'true', sort: /** @type {any} */ (q.sort) });
    });
    api.post('/indexes/:name/search', { ...read, schema: { params: Schemas.nameParams, body: Schemas.searchBody } }, async (request) => s.search(name(request), /** @type {any} */ (request.body ?? {})));
    api.get('/indexes/:name/suggest', { ...read, schema: { params: Schemas.nameParams, querystring: Schemas.suggestQuery } }, async (request) => {
      const q = query(request);
      return { items: s.suggest(name(request), /** @type {string} */ (q.q), q.limit ? Number(q.limit) : undefined), nextCursor: null };
    });

    // ---- mirror of atc-content (on demand; events do the same through the hook)
    api.post('/sync/content/:namespace', { config: { idempotent: true, audit: AuditClient.route('atc-search.content.sync', (r) => ({ type: 'namespace', id: /** @type {any} */ (r.params).namespace }), (_r, b) => ({ release: b?.release, indexed: b?.indexed, oversized: b?.oversizedCount })) }, ...write, schema: { params: Schemas.namespaceParams } }, async (request) => {
      if (!this.contentSync) throw new SearchError('SYNC_DISABLED', 'content sync is off (CONTENT_URL)');
      const ns = /** @type {{ namespace: string }} */ (request.params).namespace;
      ApiKeyAuth.assertIndex(request.apiKey, `${/** @type {any} */ (this.config.contentSync).prefix}${ns}`);
      return this.contentSync.sync(ns);
    });

    api.get('/stats', read, async (request) => {
      const counts = this.indexes.counts();
      const items = visible(request).map((i) => view(i, counts));
      return { indexes: items.length, documents: items.reduce((a, i) => a + i.documents, 0), searchesSinceStart: items.reduce((a, i) => a + i.searchesSinceStart, 0), dbBytes: this.db.sizeBytes(), items: items.map((i) => ({ name: i.name, documents: i.documents, searchesSinceStart: i.searchesSinceStart, lastIndexedAt: i.lastIndexedAt, sync: i.sync })), nextCursor: null };
    });
  }

  /** Deliveries from atc-webhook-out are verified over the method, path and raw body, so this scope keeps the body as a string. @param {FastifyInstance} hooks */
  async #registerHooks(hooks) {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    hooks.post('/v1/hooks/webhook-out', async (request, reply) => {
      if (!this.contentSync) throw new SearchError('SYNC_DISABLED', 'content sync is off (CONTENT_URL)');
      const r = await this.contentSync.receive(typeof request.body === 'string' ? request.body : '', /** @type {string|undefined} */ (request.headers['x-webhook-signature']), { method: request.method, path: request.url });
      return reply.code(200).send(r);
    });
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (request, reply) => {
      if (request.apiKey?.indexes) throw new SearchError('FORBIDDEN', 'the metrics name every index; they need a key without index scopes');
      const counts = this.indexes.counts();
      const all = this.indexes.all();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP search_indexes Indexes.',
        '# TYPE search_indexes gauge',
        `search_indexes ${all.length}`,
        '# HELP search_documents Documents per index.',
        '# TYPE search_documents gauge',
        ...all.map((i) => `search_documents{index="${i.name}"} ${counts.get(i.name)?.documents ?? 0}`),
        '# HELP search_documents_total Documents in every index.',
        '# TYPE search_documents_total gauge',
        `search_documents_total ${this.documents.total()}`,
        '# HELP search_queries_total Search requests since process start, per index.',
        '# TYPE search_queries_total counter',
        ...all.map((i) => `search_queries_total{index="${i.name}"} ${this.service.searches.get(i.name) ?? 0}`),
        '# HELP search_db_bytes Database size.',
        '# TYPE search_db_bytes gauge',
        `search_db_bytes ${this.db.sizeBytes()}`,
        '# HELP search_sync_lag_seconds Seconds from a content release\'s publication in atc-content to its mirroring here, per synced index.',
        '# TYPE search_sync_lag_seconds gauge',
        ...all.flatMap((i) => { const sync = Views.sync(i); return sync?.lagSeconds == null ? [] : [`search_sync_lag_seconds{index="${i.name}"} ${sync.lagSeconds}`]; }),
        ...(this.contentSync ? ['# HELP search_content_sync_total Content release syncs by outcome since start.', '# TYPE search_content_sync_total counter', ...Object.entries(this.contentSync.counts).map(([k, v]) => `search_content_sync_total{outcome="${k}"} ${v}`), '# HELP search_content_sync_oversized_total Texts left out of a synced index since start because they are over MAX_DOC_BYTES.', '# TYPE search_content_sync_oversized_total counter', `search_content_sync_oversized_total ${this.contentSync.oversized}`] : []),
        ...AuditMetrics.lines(this.audit),
        '# HELP search_process_uptime_seconds Process uptime.',
        '# TYPE search_process_uptime_seconds gauge',
        `search_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
