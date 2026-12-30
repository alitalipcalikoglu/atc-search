/**
 * Shared JSDoc typedefs for the search service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 * @property {string[]|null} indexes   Indexes this key may touch; null = all.
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {number} maxBatch
 * @property {number} maxDocBytes
 * @property {number} maxAttrs
 * @property {number} maxPage
 * @property {number} maxOffset
 * @property {number} maxFacetValues
 * @property {number} ftsOptimizeHours  Scheduled FTS optimize and trigram vacuum every this many hours; 0 = off.
 * @property {{ url: string, apiKey: string, timeoutMs: number, prefix: string, language: 'none'|'tr' }|null} contentSync  Mirror published content releases; null = off.
 * @property {string|null} syncHookSecret  Verifies `POST /v1/hooks/webhook-out`; null = the hook is off.
 */

/** @typedef {import('./config.js').Config} Config */

/**
 * Column weights for ranking; higher = a hit there counts more.
 * @typedef {{ title: number, body: number, tags: number }} Weights
 */

/**
 * @typedef {object} IndexRow
 * @property {string} name
 * @property {string} description
 * @property {string} weights       JSON {@link Weights}.
 * @property {string} facets        JSON string[] of attribute keys the console offers as facets.
 * @property {'none'|'tr'} language  `tr` = Turkish stemming.
 * @property {string} synonyms      JSON string[][] of synonym groups.
 * @property {string} stopwords     JSON string[] of stop-words.
 * @property {number} typo_tolerance  1 = typo correction on unless a search turns it off.
 * @property {number|null} sync_release      Content release the index mirrors (content sync only).
 * @property {number|null} synced_at         When that release was mirrored.
 * @property {number|null} sync_published_at When atc-content published it; null when unknown.
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * A document as submitted. `attrs` values are strings, numbers, booleans or arrays of them; every
 * scalar (and every array element) becomes a filterable, facetable value.
 * @typedef {object} DocumentInput
 * @property {string} id
 * @property {string} title
 * @property {string} [body]
 * @property {string[]} [tags]
 * @property {Record<string, string|number|boolean|(string|number|boolean)[]>} [attrs]
 * @property {string} [url]
 */

/**
 * @typedef {object} DocumentRow
 * @property {number} rowid
 * @property {string} index_name
 * @property {string} id
 * @property {string} title
 * @property {string} body
 * @property {string} tags          JSON string[].
 * @property {string} attrs         JSON object.
 * @property {string|null} url
 * @property {string} source
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} SearchQuery
 * @property {string} q
 * @property {Record<string, string[]>} [filters]   AND across keys, OR within a key; `gte:`/`lte:`/`gt:`/`lt:`/`between:` values are numeric ranges.
 * @property {string[]} [facets]
 * @property {number} [limit]
 * @property {string} [cursor]  Opaque `nextCursor` of the previous page.
 * @property {boolean} [highlight]
 * @property {'relevance'|'newest'|'oldest'} [sort]
 * @property {boolean} [typo]   Typo correction; omitted = the index's `typoTolerance`.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
