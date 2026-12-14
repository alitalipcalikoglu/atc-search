import { Analyzer } from '../domain/analyzer.js';
import { Terms } from '../domain/terms.js';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').DocumentRow} DocumentRow */
/** @typedef {import('../types.js').Weights} Weights */
/** @typedef {import('../domain/filters.js').ParsedFilters} ParsedFilters */

/**
 * Documents, their folded full-text rows, their attribute rows (strings and numbers) and the
 * index's term and trigram rows, written together. Search queries join them; filters are EXISTS
 * subqueries on the attribute tables.
 */
export class DocumentStore {
  static COLUMNS = 'rowid, index_name, id, title, body, tags, attrs, url, source, created_at, updated_at';

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const C = DocumentStore.COLUMNS;
    this.stmt = {
      get: db.prepare(`SELECT ${C} FROM documents WHERE index_name = ? AND id = ?`),
      byRowid: db.prepare(`SELECT ${C} FROM documents WHERE rowid = ?`),
      insert: db.prepare(`INSERT INTO documents (index_name, id, title, body, tags, attrs, url, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      update: db.prepare(`UPDATE documents SET title = ?, body = ?, tags = ?, attrs = ?, url = ?, source = ?, updated_at = ? WHERE rowid = ?`),
      delete: db.prepare(`DELETE FROM documents WHERE index_name = ? AND id = ?`),
      clear: db.prepare(`DELETE FROM documents WHERE index_name = ?`),
      rowids: db.prepare(`SELECT rowid FROM documents WHERE index_name = ?`),
      texts: db.prepare(`SELECT rowid, title, body, tags FROM documents WHERE index_name = ?`),
      ftsInsert: db.prepare(`INSERT INTO documents_fts (rowid, title, body, tags) VALUES (?, ?, ?, ?)`),
      ftsDelete: db.prepare(`DELETE FROM documents_fts WHERE rowid = ?`),
      attrsDelete: db.prepare(`DELETE FROM document_attrs WHERE doc_rowid = ?`),
      attrInsert: db.prepare(`INSERT INTO document_attrs (doc_rowid, index_name, key, value) VALUES (?, ?, ?, ?)`),
      numsDelete: db.prepare(`DELETE FROM document_attrs_num WHERE doc_rowid = ?`),
      numInsert: db.prepare(`INSERT INTO document_attrs_num (doc_rowid, index_name, key, value) VALUES (?, ?, ?, ?)`),
      total: db.prepare(`SELECT COUNT(*) AS n FROM documents`),
      termUp: db.prepare(`INSERT INTO index_terms (index_name, term, docs) VALUES (?, ?, 1) ON CONFLICT (index_name, term) DO UPDATE SET docs = docs + 1 RETURNING docs`),
      termDown: db.prepare(`UPDATE index_terms SET docs = docs - 1 WHERE index_name = ? AND term = ? RETURNING docs`),
      termDrop: db.prepare(`DELETE FROM index_terms WHERE index_name = ? AND term = ?`),
      gramInsert: db.prepare(`INSERT OR IGNORE INTO index_trigrams (index_name, gram, term) VALUES (?, ?, ?)`),
      termsClear: db.prepare(`DELETE FROM index_terms WHERE index_name = ?`),
      gramsClear: db.prepare(`DELETE FROM index_trigrams WHERE index_name = ?`),
      termKnown: db.prepare(`SELECT 1 FROM index_terms WHERE index_name = ? AND term = ?`),
      prefixKnown: db.prepare(`SELECT 1 FROM index_terms WHERE index_name = ? AND term >= ? AND term < ? LIMIT 1`),
      closest: db.prepare(`SELECT g.term AS term, COUNT(*) AS shared, t.docs AS docs FROM index_trigrams g JOIN index_terms t ON t.index_name = g.index_name AND t.term = g.term
        WHERE g.index_name = ? AND g.gram IN (SELECT value FROM json_each(?)) GROUP BY g.term ORDER BY shared DESC, docs DESC LIMIT 50`),
      termCounts: db.prepare(`SELECT (SELECT COUNT(*) FROM index_terms WHERE index_name = ?) AS terms, (SELECT COUNT(*) FROM index_trigrams WHERE index_name = ?) AS trigrams`),
    };
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.cache = new Map();
  }

  /** @param {string} index @param {string} id */
  get(index, id) {
    return /** @type {DocumentRow|undefined} */ (this.stmt.get.get(index, id));
  }

  /**
   * Insert or replace one document with its full-text, attribute and term rows. Caller holds the transaction.
   * @param {{ index: string, id: string, title: string, body: string, tags: string[], attrs: Record<string, unknown>, url: string|null, source: string }} d
   * @param {{ attrs: [string, string][], nums: [string, number][] }} rows  Flattened `[key, value]` pairs: every value as a string, numbers again as numbers.
   * @param {number} now
   * @param {Analyzer} [analyzer]
   * @returns {'created'|'updated'}
   */
  upsert(d, rows, now, analyzer = Analyzer.for('none')) {
    const existing = this.get(d.index, d.id);
    const terms = Terms.of(analyzer, [d.title, d.body, d.tags.join(' ')]);
    let rowid;
    let outcome = /** @type {'created'|'updated'} */ ('created');
    if (existing) {
      rowid = Number(existing.rowid);
      const before = DocumentStore.#termsOf(existing, analyzer);
      for (const t of before) if (!terms.has(t)) this.#termDown(d.index, t);
      for (const t of terms) if (!before.has(t)) this.#termUp(d.index, t);
      this.stmt.update.run(d.title, d.body, JSON.stringify(d.tags), JSON.stringify(d.attrs), d.url, d.source, now, rowid);
      this.stmt.ftsDelete.run(rowid);
      this.stmt.attrsDelete.run(rowid);
      this.stmt.numsDelete.run(rowid);
      outcome = 'updated';
    } else {
      rowid = Number(this.stmt.insert.run(d.index, d.id, d.title, d.body, JSON.stringify(d.tags), JSON.stringify(d.attrs), d.url, d.source, now, now).lastInsertRowid);
      for (const t of terms) this.#termUp(d.index, t);
    }
    this.stmt.ftsInsert.run(rowid, analyzer.text(d.title), analyzer.text(d.body), analyzer.text(d.tags.join(' ')));
    for (const [k, v] of rows.attrs) this.stmt.attrInsert.run(rowid, d.index, k, v);
    for (const [k, v] of rows.nums) this.stmt.numInsert.run(rowid, d.index, k, v);
    return outcome;
  }

  /** @param {string} index @param {string} id @param {Analyzer} [analyzer] */
  delete(index, id, analyzer = Analyzer.for('none')) {
    const existing = this.get(index, id);
    if (!existing) return false;
    for (const t of DocumentStore.#termsOf(existing, analyzer)) this.#termDown(index, t);
    this.stmt.ftsDelete.run(Number(existing.rowid));
    this.stmt.delete.run(index, id);
    return true;
  }

  /** Remove every document of an index (full-text and term rows included). @param {string} index */
  clear(index) {
    const rows = /** @type {{ rowid: number }[]} */ (this.stmt.rowids.all(index));
    for (const r of rows) this.stmt.ftsDelete.run(Number(r.rowid));
    this.stmt.gramsClear.run(index);
    this.stmt.termsClear.run(index);
    return Number(this.stmt.clear.run(index).changes);
  }

  /** Rewrite every full-text and term row of an index (after its language changed). Caller holds the transaction. @param {string} index @param {Analyzer} analyzer */
  reindex(index, analyzer) {
    const rows = /** @type {{ rowid: number, title: string, body: string, tags: string }[]} */ (this.stmt.texts.all(index));
    for (const r of rows) {
      this.stmt.ftsDelete.run(Number(r.rowid));
      this.stmt.ftsInsert.run(Number(r.rowid), analyzer.text(r.title), analyzer.text(r.body), analyzer.text(/** @type {string[]} */ (JSON.parse(r.tags)).join(' ')));
    }
    this.rebuildTerms(index, analyzer);
    return rows.length;
  }

  /**
   * Rebuild the index's term and trigram rows from its documents (the trigram vacuum: drops any
   * term no document holds any more and recounts the rest). Caller holds the transaction.
   * @param {string} index @param {Analyzer} analyzer
   * @returns {{ terms: number, trigrams: number }}
   */
  rebuildTerms(index, analyzer) {
    this.stmt.gramsClear.run(index);
    this.stmt.termsClear.run(index);
    for (const r of /** @type {{ title: string, body: string, tags: string }[]} */ (this.stmt.texts.all(index))) {
      for (const t of DocumentStore.#termsOf(r, analyzer)) this.#termUp(index, t);
    }
    return this.termCounts(index);
  }

  /** @param {string} index */
  termCounts(index) {
    const r = /** @type {{ terms: number, trigrams: number }} */ (this.stmt.termCounts.get(index, index));
    return { terms: Number(r.terms), trigrams: Number(r.trigrams) };
  }

  /** Does the index hold this term, or with `prefix` a term starting with it? @param {string} index @param {string} term @param {boolean} prefix */
  knows(index, term, prefix) {
    return Boolean(prefix ? this.stmt.prefixKnown.get(index, term, `${term}\u{10FFFF}`) : this.stmt.termKnown.get(index, term));
  }

  /**
   * Terms of the index closest to `term` by trigram similarity: Dice >= `Terms.MIN_DICE`, at most
   * `Terms.MAX_CLOSEST`, best first (ties: the term in more documents first).
   * @param {string} index @param {string} term
   * @returns {string[]}
   */
  closest(index, term) {
    const grams = Terms.grams(term);
    const rows = /** @type {{ term: string, shared: number, docs: number }[]} */ (this.stmt.closest.all(index, JSON.stringify(grams)));
    return rows
      .filter((r) => r.term !== term)
      .map((r) => ({ term: r.term, docs: Number(r.docs), dice: Terms.dice(Number(r.shared), grams.length, Terms.grams(r.term).length) }))
      .filter((r) => r.dice >= Terms.MIN_DICE)
      .sort((a, b) => b.dice - a.dice || b.docs - a.docs || (a.term < b.term ? -1 : 1))
      .slice(0, Terms.MAX_CLOSEST)
      .map((r) => r.term);
  }

  /** @param {{ title: string, body: string, tags: string }} r @param {Analyzer} analyzer */
  static #termsOf(r, analyzer) {
    return Terms.of(analyzer, [r.title, r.body, /** @type {string[]} */ (JSON.parse(r.tags)).join(' ')]);
  }

  /** @param {string} index @param {string} term */
  #termUp(index, term) {
    const r = /** @type {{ docs: number }} */ (this.stmt.termUp.get(index, term));
    if (Number(r.docs) === 1) for (const g of Terms.grams(term)) this.stmt.gramInsert.run(index, g, term);
  }

  /** @param {string} index @param {string} term */
  #termDown(index, term) {
    const r = /** @type {{ docs: number }|undefined} */ (this.stmt.termDown.get(index, term));
    if (r && Number(r.docs) <= 0) this.stmt.termDrop.run(index, term); // its trigrams go with it (ON DELETE CASCADE)
  }

  /**
   * Keyset page of an index over the documents that match `match` (FTS5, unranked) and `filters`;
   * `limit + 1` rows so the caller can tell a next page exists. Without a match the order is newest
   * first over `(updated_at, id)`; with one it is by document id, ascending.
   * @param {{ index: string, match: string, filters: ParsedFilters, limit: number, after: { u: number, i: string }|{ i: string }|null }} q
   * @returns {{ total: number, rows: DocumentRow[] }}
   */
  browse({ index, match, filters, limit, after }) {
    const { where, params } = this.#where(index, match, filters);
    const from = match ? 'FROM documents_fts f JOIN documents d ON d.rowid = f.rowid' : 'FROM documents d';
    const cols = DocumentStore.COLUMNS.split(', ').map((c) => `d.${c}`).join(', ');
    /** @type {string} */ let keyset = '';
    /** @type {(string|number)[]} */ const keyParams = [];
    if (after && 'u' in after) { keyset = ' AND (d.updated_at < ? OR (d.updated_at = ? AND d.id < ?))'; keyParams.push(after.u, after.u, after.i); }
    else if (after) { keyset = ' AND d.id > ?'; keyParams.push(after.i); }
    const order = match ? 'd.id ASC' : 'd.updated_at DESC, d.id DESC';
    const rows = /** @type {DocumentRow[]} */ (this.#stmt(`SELECT ${cols} ${from} WHERE ${where}${keyset} ORDER BY ${order} LIMIT ?`).all(...params, ...keyParams, limit + 1));
    const total = Number(/** @type {{ n: number }} */ (this.#stmt(`SELECT COUNT(*) AS n ${from} WHERE ${where}`).get(...params)).n);
    return { total, rows };
  }

  /** Merge the FTS5 b-trees (`optimize`): one table holds every index, so this covers all of them. */
  optimizeFts() {
    this.db.raw.exec(`INSERT INTO documents_fts (documents_fts) VALUES ('optimize')`);
  }

  /**
   * FTS5 `integrity-check` over the shared full-text table.
   * @returns {{ status: 'ok'|'corrupted', message: string|null }}
   */
  integrity() {
    try {
      this.db.raw.exec(`INSERT INTO documents_fts (documents_fts) VALUES ('integrity-check')`);
      return { status: 'ok', message: null };
    } catch (err) {
      const e = /** @type {{ errcode?: number, message?: string }} */ (err);
      // SQLITE_CORRUPT (11) and its extended codes (SQLITE_CORRUPT_VTAB = 267, ...).
      if (typeof e.errcode === 'number' && (e.errcode & 0xff) === 11) return { status: 'corrupted', message: String(e.message) };
      throw err;
    }
  }

  total() {
    return Number(/** @type {{ n: number }} */ (this.stmt.total.get()).n);
  }

  /**
   * Ranked search. `match` empty = browse (newest first) with filters only.
   * @param {object} q
   * @param {string} q.index
   * @param {string} q.match
   * @param {Weights} q.weights
   * @param {ParsedFilters} q.filters
   * @param {'relevance'|'newest'|'oldest'} q.sort
   * @param {number} q.limit
   * @param {number} q.offset
   * @returns {{ total: number, rows: (DocumentRow & { rank: number })[] }}
   */
  search({ index, match, weights, filters, sort, limit, offset }) {
    const { where, params } = this.#where(index, match, filters);
    const from = match ? 'FROM documents_fts f JOIN documents d ON d.rowid = f.rowid' : 'FROM documents d';
    const rank = match ? `bm25(documents_fts, ${weights.title}, ${weights.body}, ${weights.tags})` : '0';
    const order = sort === 'newest' ? 'd.updated_at DESC, d.rowid DESC' : sort === 'oldest' ? 'd.updated_at ASC, d.rowid ASC' : match ? 'rank ASC, d.updated_at DESC' : 'd.updated_at DESC, d.rowid DESC';
    const cols = DocumentStore.COLUMNS.split(', ').map((c) => `d.${c}`).join(', ');
    const rows = /** @type {(DocumentRow & { rank: number })[]} */ (this.#stmt(`SELECT ${cols}, ${rank} AS rank ${from} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, limit, offset));
    const total = Number(/** @type {{ n: number }} */ (this.#stmt(`SELECT COUNT(*) AS n ${from} WHERE ${where}`).get(...params)).n);
    return { total, rows };
  }

  /**
   * Value counts for one attribute key over the matched set.
   * @param {{ index: string, match: string, filters: ParsedFilters, key: string, limit: number }} q
   */
  facet({ index, match, filters, key, limit }) {
    const { where, params } = this.#where(index, match, filters);
    const from = match ? 'FROM documents_fts f JOIN documents d ON d.rowid = f.rowid' : 'FROM documents d';
    const sql = `SELECT a.value, COUNT(*) AS n ${from} JOIN document_attrs a ON a.doc_rowid = d.rowid AND a.key = ? WHERE ${where} GROUP BY a.value ORDER BY n DESC, a.value LIMIT ?`;
    return /** @type {{ value: string, n: number }[]} */ (this.#stmt(sql).all(key, ...params, limit)).map((r) => ({ value: r.value, count: Number(r.n) }));
  }

  /**
   * Titles starting with the folded prefix, for type-ahead.
   * @param {string} index @param {string} match @param {number} limit
   */
  suggest(index, match, limit) {
    const rows = /** @type {{ id: string, title: string }[]} */ (this.#stmt(`SELECT d.id, d.title FROM documents_fts f JOIN documents d ON d.rowid = f.rowid WHERE documents_fts MATCH ? AND d.index_name = ? ORDER BY bm25(documents_fts, 10, 1, 1) LIMIT ?`).all(match, index, limit));
    return rows;
  }

  /**
   * @param {string} index
   * @param {string} match
   * @param {ParsedFilters} filters
   */
  #where(index, match, filters) {
    /** @type {string[]} */ const where = ['d.index_name = ?'];
    /** @type {(string|number)[]} */ const params = [index];
    if (match) { where.unshift('documents_fts MATCH ?'); params.unshift(match); }
    for (const [key, values] of Object.entries(filters.eq)) {
      if (!values.length) continue;
      // One placeholder whatever the value count: the SQL shape (and so the prepared statement) does
      // not vary with the caller's filter values.
      where.push('EXISTS (SELECT 1 FROM document_attrs a WHERE a.doc_rowid = d.rowid AND a.key = ? AND a.value IN (SELECT value FROM json_each(?)))');
      params.push(key, JSON.stringify(values));
    }
    for (const [key, r] of Object.entries(filters.ranges)) {
      // Every range of a key is one interval (Filters.parse intersects them), so one fixed shape per key.
      where.push('EXISTS (SELECT 1 FROM document_attrs_num n WHERE n.doc_rowid = d.rowid AND n.key = ? AND n.value >= ? AND n.value <= ? AND (n.value > ? OR ?) AND (n.value < ? OR ?))');
      params.push(key, r.lo, r.hi, r.lo, r.loInc ? 1 : 0, r.hi, r.hiInc ? 1 : 0);
    }
    return { where: where.join(' AND '), params };
  }

  /** Prepared statements kept at most; the shape still varies with the number of filter keys, so the cache is bounded. */
  static CACHE_MAX = 128;

  /** @param {string} sql */
  #stmt(sql) {
    let s = this.cache.get(sql);
    if (s) { this.cache.delete(sql); this.cache.set(sql, s); return s; } // most recently used last
    s = this.db.prepare(sql);
    this.cache.set(sql, s);
    if (this.cache.size > DocumentStore.CACHE_MAX) this.cache.delete(/** @type {string} */ (this.cache.keys().next().value));
    return s;
  }
}
