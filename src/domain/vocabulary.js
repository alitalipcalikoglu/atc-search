import { SearchError } from './errors.js';
import { TextFold } from './text-fold.js';

/** @typedef {import('./analyzer.js').Analyzer} Analyzer */

/**
 * Query-time vocabulary of one index: synonym groups and stop-words. Both are stored as the caller
 * wrote them and analyzed with the index's analyzer when a search runs, so a later language change
 * needs no rewrite. A query word in a synonym group matches any entry of the group (OR); a
 * stop-word is dropped from the query unless the query holds nothing else.
 */
export class Vocabulary {
  /** Groups per index, and stop-words per index; more is `413 BATCH_TOO_LARGE`. */
  static MAX_ENTRIES = 1_000;
  static MAX_GROUP = 20;
  static MAX_WORD = 100;

  /**
   * @param {{ synonyms: string, stopwords: string }} row  The index row (JSON columns).
   * @param {Analyzer} analyzer
   */
  constructor(row, analyzer) {
    /** Folded stop-words. @type {Set<string>} */
    this.stop = new Set(/** @type {string[]} */ (JSON.parse(row.stopwords)).flatMap((w) => TextFold.tokens(TextFold.fold(w)).map((t) => t.text)));
    /** Analyzed single-word entry → FTS5 phrases of every entry in its groups. @type {Map<string, string[]>} */
    this.synonyms = new Map();
    for (const group of /** @type {string[][]} */ (JSON.parse(row.synonyms))) {
      const entries = group.map((e) => TextFold.tokens(TextFold.fold(e)).map((t) => analyzer.term(t.text))).filter((w) => w.length);
      const phrases = [...new Set(entries.map((w) => `"${w.join(' ')}"`))];
      for (const words of entries) {
        if (words.length !== 1) continue;
        const known = this.synonyms.get(words[0]) ?? [];
        this.synonyms.set(words[0], [...new Set([...known, ...phrases.filter((p) => p !== `"${words[0]}"`)])]);
      }
    }
  }

  /** @param {string} folded A folded query word. */
  isStop(folded) {
    return this.stop.has(folded);
  }

  /**
   * Validated synonym groups: entries trimmed, whitespace collapsed, duplicates (after folding)
   * dropped, at least two distinct entries per group.
   * @param {unknown} groups
   * @returns {string[][]}
   */
  static synonymGroups(groups) {
    if (!Array.isArray(groups)) throw new SearchError('INVALID_QUERY', 'groups must be an array of arrays of words');
    if (groups.length > Vocabulary.MAX_ENTRIES) throw new SearchError('BATCH_TOO_LARGE', `at most ${Vocabulary.MAX_ENTRIES} synonym groups per index`);
    return groups.map((g, i) => {
      if (!Array.isArray(g) || g.length > Vocabulary.MAX_GROUP) throw new SearchError('INVALID_QUERY', `groups[${i}] must be an array of 2-${Vocabulary.MAX_GROUP} entries`);
      /** @type {Map<string, string>} */ const seen = new Map();
      for (const raw of g) {
        const entry = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
        if (!entry || entry.length > Vocabulary.MAX_WORD || !TextFold.tokens(entry).length) throw new SearchError('INVALID_QUERY', `groups[${i}] entries must be words of 1-${Vocabulary.MAX_WORD} characters`);
        const key = TextFold.tokens(TextFold.fold(entry)).map((t) => t.text).join(' ');
        if (!seen.has(key)) seen.set(key, entry);
      }
      if (seen.size < 2) throw new SearchError('INVALID_QUERY', `groups[${i}] needs at least two different entries`);
      return [...seen.values()];
    });
  }

  /**
   * Validated stop-words: one word each, duplicates (after folding) dropped.
   * @param {unknown} words
   * @returns {string[]}
   */
  static stopwords(words) {
    if (!Array.isArray(words)) throw new SearchError('INVALID_QUERY', 'words must be an array of words');
    if (words.length > Vocabulary.MAX_ENTRIES) throw new SearchError('BATCH_TOO_LARGE', `at most ${Vocabulary.MAX_ENTRIES} stop-words per index`);
    /** @type {Map<string, string>} */ const seen = new Map();
    words.forEach((raw, i) => {
      const word = typeof raw === 'string' ? raw.trim() : '';
      const tokens = TextFold.tokens(TextFold.fold(word));
      if (!word || word.length > Vocabulary.MAX_WORD || tokens.length !== 1) throw new SearchError('INVALID_QUERY', `words[${i}] must be one word of 1-${Vocabulary.MAX_WORD} characters`);
      if (!seen.has(tokens[0].text)) seen.set(tokens[0].text, word);
    });
    return [...seen.values()];
  }
}
