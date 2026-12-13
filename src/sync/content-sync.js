import { Signer } from '@atc-web/atc-service-core/http';
import { SearchError } from '../domain/errors.js';

/**
 * Mirrors published atc-content releases into search: one index per namespace
 * (`<prefix><namespace>`), one document per key and locale, the translated text as title, the
 * key's description as body, `namespace`/`locale`/`key` as attributes. Driven by
 * `content.release.published` / `content.release.rolled_back` events from atc-webhook-out, or
 * on demand. Each sync replaces the index's documents with the release's content.
 */
export class ContentSync {
  /** Default byte cap on one atc-content response body. */
  static MAX_BYTES = 64 * 1024 * 1024;

  static EVENTS = new Set(['content.release.published', 'content.release.rolled_back']);

  /**
   * @param {object} o
   * @param {import('../domain/search-service.js').SearchService} o.service
   * @param {{ url: string, apiKey: string, timeoutMs: number, prefix: string, language: 'none'|'tr' }} o.target
   * @param {string|null} o.hookSecret
   * @param {typeof fetch} [o.fetch]
   * @param {() => number} [o.now]
   * @param {number} [o.maxBytes]  Byte cap on one atc-content response body (default 64 MiB).
   */
  constructor({ service, target, hookSecret, fetch: fetchImpl = fetch, now = Date.now, maxBytes = ContentSync.MAX_BYTES }) {
    this.service = service;
    this.target = target;
    this.hookSecret = hookSecret;
    this.fetch = fetchImpl;
    this.now = now;
    /** @type {Record<'ok'|'failed'|'ignored', number>} */
    this.counts = { ok: 0, failed: 0, ignored: 0 };
    /** Largest body accepted from atc-content; a release is JSON text, far below this. */
    this.maxBytes = maxBytes;
    /** @type {Map<string, Promise<unknown>>} One chain per namespace: syncs of one namespace never interleave. */
    this.chains = new Map();
  }

  /** @param {string} path */
  async #get(path) {
    const res = await this.fetch(`${this.target.url}${path}`, { headers: { authorization: `Bearer ${this.target.apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(this.target.timeoutMs) });
    const body = await this.#readJson(res);
    if (!res.ok) throw new SearchError(res.status === 404 ? 'NAMESPACE_NOT_FOUND' : 'UPSTREAM_FAILED', `atc-content answered ${res.status}: ${body?.error?.message ?? ''}`.trim());
    return body;
  }

  /**
   * Body as JSON, read with a byte cap (a misbehaving or hijacked upstream cannot exhaust memory);
   * `null` when it is not JSON.
   * @param {Response} res
   * @returns {Promise<any>}
   */
  async #readJson(res) {
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > this.maxBytes) throw new SearchError('UPSTREAM_FAILED', `atc-content body of ${declared} bytes exceeds the ${this.maxBytes}-byte cap`);
    if (!res.body) return null;
    const reader = res.body.getReader();
    /** @type {Uint8Array[]} */ const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > this.maxBytes) { await reader.cancel(); throw new SearchError('UPSTREAM_FAILED', `atc-content body exceeds the ${this.maxBytes}-byte cap`); }
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  }

  /**
   * Mirror one release (the newest when `release` is omitted). Syncs of one namespace run one after
   * another, and a release older than the one already mirrored is skipped (`skipped: true`), so two
   * deliveries racing each other (published r8, rolled back to r9) always leave the newest in place.
   * @param {string} namespace @param {number} [release]
   */
  sync(namespace, release) {
    if (!/^[a-z0-9]+([.\-_][a-z0-9]+)*$/.test(namespace)) throw new SearchError('INVALID_QUERY', 'not a namespace name');
    const previous = this.chains.get(namespace) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.#sync(namespace, release));
    this.chains.set(namespace, run);
    run.finally(() => { if (this.chains.get(namespace) === run) this.chains.delete(namespace); }).catch(() => {});
    return run;
  }

  /** The release number an index currently mirrors (recorded by the sync itself); 0 when none. @param {string} index */
  #mirrored(index) {
    return Number(this.service.indexes.get(index)?.sync_release ?? 0);
  }

  /** @param {string} namespace @param {number} [release] */
  async #sync(namespace, release) {
    try {
      const ns = encodeURIComponent(namespace);
      const number = release ?? (await this.#get(`/v1/namespaces/${ns}/releases?limit=1`)).items?.[0]?.number;
      if (number === undefined || number === null) throw new SearchError('INVALID_QUERY', `namespace "${namespace}" has no published release yet`);
      if (!Number.isSafeInteger(number) || number < 1) throw new SearchError('UPSTREAM_FAILED', 'atc-content answered with a release number that is not a positive integer');
      const index = `${this.target.prefix}${namespace}`;
      const mirrored = this.#mirrored(index);
      if (Number(number) < mirrored) { this.counts.ignored++; return { index, release: Number(number), removed: 0, indexed: 0, skipped: true, mirrored }; }
      const body = await this.#get(`/v1/namespaces/${ns}/releases/${number}`);
      const content = ContentSync.#releaseContent(body);
      const published = typeof body.release.createdAt === 'string' ? Date.parse(body.release.createdAt) : NaN;
      /** @type {import('../types.js').DocumentInput[]} */
      const docs = [];
      for (const [key, k] of Object.entries(content.keys)) {
        if (!k || typeof k !== 'object' || !k.values || typeof k.values !== 'object') throw new SearchError('UPSTREAM_FAILED', `atc-content key "${key}" has an unexpected shape`);
        for (const [locale, value] of Object.entries(k.values)) {
          if (typeof value !== 'string' || !value.trim()) continue;
          const id = `${locale}:${key}`;
          if (id.length > 200) throw new SearchError('UPSTREAM_FAILED', `atc-content key "${key}" is too long to index (id over 200 characters)`);
          docs.push({ id, title: value, body: typeof k.description === 'string' ? k.description : '', tags: [locale], attrs: { namespace, locale, key } });
        }
      }
      const description = `Published content of "${namespace}", release ${number} (atc-content)`;
      const r = this.service.replaceIndex(index, docs, 'atc-content', { description, facets: ['locale'], language: this.target.language }, { release: Number(number), publishedAt: Number.isFinite(published) ? published : null });
      this.counts.ok++;
      return { index, release: Number(number), ...r };
    } catch (err) {
      this.counts.failed++;
      throw err;
    }
  }

  /**
   * The release body as atc-content documents it, or `UPSTREAM_FAILED` on any other shape.
   * @param {any} body
   * @returns {{ keys: Record<string, { description?: unknown, values?: unknown }> }}
   */
  static #releaseContent(body) {
    const content = body?.release?.content;
    if (!content || typeof content !== 'object' || !content.keys || typeof content.keys !== 'object' || Array.isArray(content.keys)) throw new SearchError('UPSTREAM_FAILED', 'atc-content answered with an unexpected release shape');
    return content;
  }

  /**
   * A delivery from atc-webhook-out, signed (`v2`) over the method, the request path and the raw body.
   * @param {string} raw @param {string|undefined} signature
   * @param {{ method: string, path: string }} scope The request's method and path with its query string.
   */
  async receive(raw, signature, scope) {
    if (!this.hookSecret) throw new SearchError('HOOK_DISABLED', 'SYNC_HOOK_SECRET is not set; the hook is off');
    if (!signature || !Signer.verify([this.hookSecret], raw, signature, { now: this.now(), scope })) throw new SearchError('INVALID_SIGNATURE', 'signature does not match');
    /** @type {any} */ let event;
    try { event = JSON.parse(raw); } catch { throw new SearchError('INVALID_QUERY', 'body is not JSON'); }
    if (!ContentSync.EVENTS.has(String(event?.type)) || typeof event?.data?.namespace !== 'string') { this.counts.ignored++; return { outcome: 'ignored' }; }
    const r = await this.sync(event.data.namespace, Number.isInteger(event.data.release) ? event.data.release : undefined);
    return { outcome: 'synced', ...r };
  }
}
