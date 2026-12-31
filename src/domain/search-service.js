import { SearchError } from './errors.js';
import { Highlighter } from './highlighter.js';
import { QueryParser } from './query-parser.js';
import { Analyzer } from './analyzer.js';
import { TextFold } from './text-fold.js';
import { Filters } from './filters.js';
import { Vocabulary } from './vocabulary.js';
import { Cursor } from '@atc-web/atc-service-core/pagination';

/** @typedef {import('../types.js').IndexRow} IndexRow */
/** @typedef {import('../types.js').DocumentInput} DocumentInput */
/** @typedef {import('../types.js').DocumentRow} DocumentRow */
/** @typedef {import('../types.js').Weights} Weights */
/** @typedef {import('../types.js').SearchQuery} SearchQuery */

/** Index lifecycle, document validation and bulk indexing, ranked search with facets, suggestions, FTS maintenance. */
export class SearchService {
  static NAME = /^[a-z0-9]+([.\-_][a-z0-9]+)*$/;
  static ATTR_KEY = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
  static DEFAULT_WEIGHTS = /** @type {Weights} */ ({ title: 5, body: 1, tags: 3 });

  /**
   * @param {object} deps
   * @param {import('../db.js').Database} deps.db
   * @param {import('../store/index-store.js').IndexStore} deps.indexes
   * @param {import('../store/document-store.js').DocumentStore} deps.documents
   * @param {{ maxBatch: number, maxDocBytes: number, maxAttrs: number, maxPage: number, maxOffset: number, maxFacetValues: number }} deps.options
   * @param {() => number} [deps.now]
   */
  constructor({ db, indexes, documents, options, now = Date.now }) {
    this.db = db;
    this.indexes = indexes;
    this.documents = documents;
    this.options = options;
    this.now = now;
    /** Searches served since start, per index. @type {Map<string, number>} */
    this.searches = new Map();
  }

  // ---- indexes

  /**
   * @param {{ name: string, description?: string, weights?: Partial<Weights>, facets?: string[], language?: 'none'|'tr', typoTolerance?: boolean }} input
   * @param {string} actor
   */
  createIndex(input, actor) {
    if (this.indexes.get(input.name)) throw new SearchError('INDEX_EXISTS', `index "${input.name}" already exists`);
    const now = this.now();
    return this.indexes.insert({
      name: input.name, description: input.description ?? '', weights: JSON.stringify(SearchService.#weights(input.weights)), facets: JSON.stringify(SearchService.#facets(input.facets)), language: SearchService.#language(input.language),
      synonyms: '[]', stopwords: '[]', typo_tolerance: input.typoTolerance ? 1 : 0, sync_release: null, synced_at: null, sync_published_at: null,
      created_by: actor, created_at: now, updated_at: now,
    });
  }

  /** @param {string} name */
  getIndex(name) {
    return this.indexes.require(name);
  }

  /**
   * @param {string} name
   * @param {{ description?: string, weights?: Partial<Weights>, facets?: string[], language?: 'none'|'tr', typoTolerance?: boolean }} patch
   */
  updateIndex(name, patch) {
    const row = this.indexes.require(name);
    const language = patch.language === undefined ? row.language : SearchService.#language(patch.language);
    const next = {
      ...row,
      description: patch.description ?? row.description,
      weights: patch.weights === undefined ? row.weights : JSON.stringify(SearchService.#weights({ ...JSON.parse(row.weights), ...patch.weights })),
      facets: patch.facets === undefined ? row.facets : JSON.stringify(SearchService.#facets(patch.facets)),
      language,
      typo_tolerance: patch.typoTolerance === undefined ? row.typo_tolerance : patch.typoTolerance ? 1 : 0,
      updated_at: this.now(),
    };
    // A new language rewrites the index's full-text rows in the same transaction, so queries never see a mix.
    return this.db.transaction(() => {
      if (language !== row.language) this.documents.reindex(name, Analyzer.for(language));
      return this.indexes.update(next);
    });
  }

  /**
   * Replace the index's synonym groups (applied at query time, no reindex).
   * @param {string} name @param {unknown} groups
   */
  setSynonyms(name, groups) {
    const row = this.indexes.require(name);
    const synonyms = JSON.stringify(Vocabulary.synonymGroups(groups));
    return this.db.transaction(() => this.indexes.update({ ...row, synonyms, updated_at: this.now() }));
  }

  /**
   * Replace the index's stop-words (applied at query time, no reindex).
   * @param {string} name @param {unknown} words
   */
  setStopwords(name, words) {
    const row = this.indexes.require(name);
    const stopwords = JSON.stringify(Vocabulary.stopwords(words));
    return this.db.transaction(() => this.indexes.update({ ...row, stopwords, updated_at: this.now() }));
  }

  /** Deletes the index and every document in it. @param {string} name */
  removeIndex(name) {
    this.indexes.require(name);
    this.db.transaction(() => { this.documents.clear(name); this.indexes.delete(name); });
  }

  /** @param {string} name */
  clearIndex(name) {
    this.indexes.require(name);
    return this.db.transaction(() => this.documents.clear(name));
  }

  // ---- documents

  /**
   * Validate and index a batch in one transaction: either every document lands or none.
   * @param {string} index
   * @param {DocumentInput[]} docs
   * @param {string} source
   */
  upsert(index, docs, source) {
    this.indexes.require(index);
    if (docs.length > this.options.maxBatch) throw new SearchError('BATCH_TOO_LARGE', `at most ${this.options.maxBatch} documents per request`);
    const prepared = docs.map((d, i) => this.#validate(d, i));
    const ids = new Set(prepared.map((p) => p.doc.id));
    if (ids.size !== prepared.length) throw new SearchError('INVALID_DOCUMENT', 'duplicate ids in one batch');
    const analyzer = Analyzer.for(this.indexes.require(index).language);
    return this.db.transaction(() => {
      const now = this.now();
      let created = 0;
      let updated = 0;
      for (const p of prepared) {
        if (this.documents.upsert({ index, source, ...p.doc }, p.rows, now, analyzer) === 'created') created++;
        else updated++;
      }
      return { created, updated };
    });
  }

  /**
   * Make an index hold exactly these documents (created on first use), in one transaction: what a
   * mirror of another system does. Not bound by MAX_BATCH; every document is still validated. One over
   * MAX_DOC_BYTES is left out and reported in `oversized` (ids), so it does not hold back the others.
   * @param {string} index
   * @param {DocumentInput[]} docs
   * @param {string} source
   * @param {{ description: string, facets: string[], language: 'none'|'tr' }} create  Definition when the index does not exist yet.
   * @param {{ release: number, publishedAt: number|null }} [sync]  The content release this replace mirrors, recorded in the same transaction.
   */
  replaceIndex(index, docs, source, create, sync) {
    /** @type {string[]} */
    const oversized = [];
    const prepared = docs.flatMap((d, i) => {
      try {
        return [this.#validate(d, i)];
      } catch (err) {
        if (!(err instanceof SearchError) || err.code !== 'DOCUMENT_TOO_LARGE') throw err;
        oversized.push(d.id);
        return [];
      }
    });
    return this.db.transaction(() => {
      if (!this.indexes.get(index)) this.createIndex({ name: index, ...create }, source);
      const analyzer = Analyzer.for(this.indexes.require(index).language);
      const removed = this.documents.clear(index);
      const now = this.now();
      for (const p of prepared) this.documents.upsert({ index, source, ...p.doc }, p.rows, now, analyzer);
      if (sync) this.indexes.setSync(index, { description: create.description, release: sync.release, syncedAt: now, publishedAt: sync.publishedAt });
      return { removed, indexed: prepared.length, oversized };
    });
  }

  /** @param {string} index @param {string} id */
  getDocument(index, id) {
    this.indexes.require(index);
    const row = this.documents.get(index, id);
    if (!row) throw new SearchError('DOCUMENT_NOT_FOUND', `document "${id}" not found in "${index}"`);
    return row;
  }

  /** @param {string} index @param {string} id */
  removeDocument(index, id) {
    const analyzer = Analyzer.for(this.indexes.require(index).language);
    if (!this.db.transaction(() => this.documents.delete(index, id, analyzer))) throw new SearchError('DOCUMENT_NOT_FOUND', `document "${id}" not found in "${index}"`);
  }

  // ---- search

  /**
   * @param {string} index
   * @param {SearchQuery} q
   */
  search(index, q) {
    const row = this.indexes.require(index);
    const limit = Math.min(q.limit ?? 20, this.options.maxPage);
    const offset = q.cursor ? Cursor.decode(q.cursor, SearchService.#isOffset).o : 0;
    if (offset > this.options.maxOffset) throw new SearchError('INVALID_QUERY', `offset must be <= ${this.options.maxOffset}`);
    const { analyzer, parsed, filters, facets: facetKeys } = this.#matching(row, q);
    const weights = /** @type {Weights} */ (JSON.parse(row.weights));
    const { total, rows } = this.documents.search({ index, match: parsed.match, weights, filters, sort: q.sort ?? 'relevance', limit, offset });
    const hl = q.highlight ? new Highlighter(parsed.terms, {}, (w) => analyzer.term(w)) : null;
    const facets = this.#facetCounts(index, parsed.match, filters, facetKeys);
    this.searches.set(index, (this.searches.get(index) ?? 0) + 1);
    const next = offset + rows.length;
    return {
      total, query: parsed.match, corrected: parsed.corrected,
      nextCursor: rows.length === limit && next < total && next <= this.options.maxOffset ? Cursor.encode({ o: next }) : null,
      items: rows.map((r) => ({ ...SearchService.view(r), score: parsed.match ? -Number(r.rank) : null, ...(hl ? { highlights: { title: hl.mark(r.title), body: hl.snippet(r.body) } } : {}) })),
      facets,
    };
  }

  /**
   * The match, filters and facet keys a search or a browse applies: one grammar for both. `q` goes
   * through the query parser with the index's synonyms and stop-words, and typo correction when
   * `q.typo` (or the index default) asks for it.
   * @param {IndexRow} row @param {{ q?: string, filters?: Record<string, string[]|string>, facets?: string[], typo?: boolean }} q
   */
  #matching(row, q) {
    const index = row.name;
    const analyzer = Analyzer.for(row.language);
    const typo = q.typo ?? row.typo_tolerance === 1;
    const corrector = typo ? { known: (/** @type {string} */ t, /** @type {boolean} */ p) => this.documents.knows(index, t, p), closest: (/** @type {string} */ t) => this.documents.closest(index, t) } : null;
    const parsed = QueryParser.parse(q.q ?? '', (w) => analyzer.term(w), { vocabulary: new Vocabulary(row, analyzer), corrector, open: (w) => analyzer.open(w) });
    return { analyzer, parsed, filters: Filters.parse(q.filters), facets: SearchService.#facets(q.facets) };
  }

  /** @param {string} index @param {string} match @param {import('./filters.js').ParsedFilters} filters @param {string[]} keys */
  #facetCounts(index, match, filters, keys) {
    return Object.fromEntries(keys.map((key) => [key, this.documents.facet({ index, match, filters, key, limit: this.options.maxFacetValues })]));
  }

  /**
   * Keyset browse of an index. Applies the same `q`, `filters` and `facets` as {@link search}, but
   * unranked: without `q` newest first over `(updated_at, id)`, with `q` the matching documents by
   * id, ascending. Pages stay stable while documents are written, and there is no depth limit. A
   * cursor only continues the order it came from (a newest-first cursor sent with `q`, or the other
   * way round, is `400 INVALID_CURSOR`). Not counted as a search.
   * @param {string} index
   * @param {{ limit?: number, cursor?: string, q?: string, filters?: Record<string, string[]|string>, facets?: string[] }} q
   */
  browse(index, q) {
    const row = this.indexes.require(index);
    const limit = Math.min(q.limit ?? 50, this.options.maxPage);
    const { parsed, filters, facets: facetKeys } = this.#matching(row, q);
    const byId = parsed.match !== '';
    /** @type {{ u: number, i: string }|{ i: string }|null} */
    const after = q.cursor === undefined ? null : byId ? Cursor.decode(q.cursor, SearchService.#isIdPosition) : Cursor.decode(q.cursor, SearchService.#isNewestPosition);
    const { total, rows } = this.documents.browse({ index, match: parsed.match, filters, limit, after });
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = more && last ? Cursor.encode(byId ? { i: last.id } : { u: Number(last.updated_at), i: last.id }) : null;
    return { items: page.map((r) => SearchService.view(r)), total, query: parsed.match, corrected: parsed.corrected, facets: this.#facetCounts(index, parsed.match, filters, facetKeys), nextCursor };
  }

  /** @param {Record<string, unknown>} p @returns {p is { u: number, i: string }} */
  static #isNewestPosition(p) {
    return Object.keys(p).length === 2 && Number.isSafeInteger(p.u) && SearchService.#isDocId(p.i);
  }

  /** @param {Record<string, unknown>} p @returns {p is { i: string }} */
  static #isIdPosition(p) {
    return Object.keys(p).length === 1 && SearchService.#isDocId(p.i);
  }

  /** @param {unknown} i */
  static #isDocId(i) {
    return typeof i === 'string' && i.length >= 1 && i.length <= 200;
  }

  /** Search pages are ranked, so their cursor carries the offset. @param {Record<string, unknown>} p @returns {p is { o: number }} */
  static #isOffset(p) {
    return Object.keys(p).length === 1 && Number.isSafeInteger(p.o) && Number(p.o) >= 0;
  }

  // ---- maintenance

  /**
   * FTS5 `optimize` (merges the b-trees of the shared full-text table, every index included) and a
   * trigram vacuum of this index (its term rows rebuilt from its documents).
   * @param {string} name
   */
  optimize(name) {
    const analyzer = Analyzer.for(this.indexes.require(name).language);
    const started = this.now();
    const counts = this.db.transaction(() => { this.documents.optimizeFts(); return this.documents.rebuildTerms(name, analyzer); });
    return { index: name, ...counts, durationMs: Math.max(0, this.now() - started) };
  }

  /** {@link optimize} for every index: one FTS5 merge, then the trigram vacuum of each index. The scheduled run. */
  optimizeAll() {
    const started = this.now();
    const all = this.indexes.all();
    this.db.transaction(() => {
      this.documents.optimizeFts();
      for (const row of all) this.documents.rebuildTerms(row.name, Analyzer.for(row.language));
    });
    return { indexes: all.length, durationMs: Math.max(0, this.now() - started) };
  }

  /**
   * FTS5 `integrity-check`. The full-text table is shared by every index, so the answer is about all of them.
   * @param {string} name
   */
  integrity(name) {
    this.indexes.require(name);
    return { index: name, ...this.documents.integrity() };
  }

  /**
   * Type-ahead on titles: every word typed is in the title, in any place, the last one as a prefix.
   * @param {string} index @param {string} q @param {number} [limit]
   */
  suggest(index, q, limit = 10) {
    const analyzer = Analyzer.for(this.indexes.require(index).language);
    const words = TextFold.tokens(TextFold.fold(q)).map((t) => t.text);
    const last = words.pop();
    if (last === undefined) return [];
    const typed = [`"${analyzer.term(last)}"*`, ...analyzer.open(last).map((s) => `"${s}"`)].join(' OR ');
    const match = `title : (${[...words.map((w) => `"${analyzer.term(w)}"`), `(${typed})`].join(' AND ')})`;
    return this.documents.suggest(index, match, Math.min(limit, this.options.maxPage));
  }

  /** @param {DocumentRow} r */
  static view(r) {
    return { id: r.id, title: r.title, body: r.body, tags: /** @type {string[]} */ (JSON.parse(r.tags)), attrs: JSON.parse(r.attrs), url: r.url, source: r.source, createdAt: new Date(Number(r.created_at)).toISOString(), updatedAt: new Date(Number(r.updated_at)).toISOString() };
  }

  /**
   * @param {DocumentInput} d
   * @param {number} i
   */
  #validate(d, i) {
    const at = `documents[${i}]`;
    if (typeof d.id !== 'string' || !d.id || d.id.length > 200) throw new SearchError('INVALID_DOCUMENT', `${at}.id must be a string of 1-200 characters`);
    if (typeof d.title !== 'string' || !d.title.trim()) throw new SearchError('INVALID_DOCUMENT', `${at}.title is required`);
    const tags = [...new Set((d.tags ?? []).map((t) => String(t).trim()).filter(Boolean))];
    /** @type {[string, string][]} */ const attrRows = tags.map((t) => ['tags', t]);
    /** @type {[string, number][]} */ const numRows = [];
    /** @type {Record<string, unknown>} */ const attrs = {};
    for (const [key, value] of Object.entries(d.attrs ?? {})) {
      if (!SearchService.ATTR_KEY.test(key) || key === 'tags') throw new SearchError('INVALID_DOCUMENT', `${at}.attrs key "${key}" is not allowed`);
      const values = Array.isArray(value) ? value : [value];
      for (const v of values) {
        if (!['string', 'number', 'boolean'].includes(typeof v)) throw new SearchError('INVALID_DOCUMENT', `${at}.attrs.${key} must be a string, number, boolean or an array of strings`);
        attrRows.push([key, String(v)]);
        if (typeof v === 'number' && Number.isFinite(v)) numRows.push([key, v]);
      }
      attrs[key] = value;
    }
    if (attrRows.length > this.options.maxAttrs) throw new SearchError('INVALID_DOCUMENT', `${at} has more than ${this.options.maxAttrs} attribute values`);
    const doc = { id: d.id, title: d.title.trim(), body: (d.body ?? '').trim(), tags, attrs, url: d.url ?? null };
    const bytes = Buffer.byteLength(JSON.stringify(doc));
    if (bytes > this.options.maxDocBytes) throw new SearchError('DOCUMENT_TOO_LARGE', `${at} is ${bytes} bytes, limit ${this.options.maxDocBytes}`);
    return { doc, rows: { attrs: attrRows, nums: numRows } };
  }

  /** @param {string|undefined} l @returns {'none'|'tr'} */
  static #language(l) {
    if (l === undefined) return 'none';
    if (l !== 'none' && l !== 'tr') throw new SearchError('INVALID_QUERY', 'language must be "none" or "tr"');
    return l;
  }

  /** @param {Partial<Weights>|undefined} w @returns {Weights} */
  static #weights(w) {
    const out = { ...SearchService.DEFAULT_WEIGHTS, ...w };
    for (const [k, v] of Object.entries(out)) if (typeof v !== 'number' || !(v >= 0 && v <= 100)) throw new SearchError('INVALID_QUERY', `weight ${k} must be between 0 and 100`);
    return out;
  }

  /** @param {string[]|undefined} keys */
  static #facets(keys) {
    const out = [...new Set((keys ?? []).map((k) => k.trim()).filter(Boolean))];
    if (out.length > 20) throw new SearchError('INVALID_QUERY', 'at most 20 facets');
    for (const k of out) if (!SearchService.ATTR_KEY.test(k) && k !== 'tags') throw new SearchError('INVALID_QUERY', `facet "${k}" is not a valid attribute key`);
    return out;
  }
}
