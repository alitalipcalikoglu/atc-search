import { TextFold } from './text-fold.js';

/** @typedef {import('./analyzer.js').Analyzer} Analyzer */

/**
 * Terms and trigrams for typo correction. A term is a word as the index's analyzer stores it; its
 * trigrams are the three-character windows of the term padded with one space on each side
 * (`kot` → ` ko`, `kot`, `ot `), counted in code points, the same windows the schema migration
 * builds in SQL. Similarity is the Dice coefficient over the two trigram sets.
 */
export class Terms {
  /** Longer tokens (ids, hashes, base64) are not tracked: nobody misspells them on purpose. */
  static MAX_LENGTH = 40;
  /** Least similarity for a correction, and the most corrections offered for one word. */
  static MIN_DICE = 0.6;
  static MAX_CLOSEST = 3;

  /**
   * Distinct terms of a document's searchable texts.
   * @param {Analyzer} analyzer @param {string[]} texts
   * @returns {Set<string>}
   */
  static of(analyzer, texts) {
    /** @type {Set<string>} */ const out = new Set();
    for (const text of texts) for (const t of TextFold.tokens(analyzer.text(text))) if ([...t.text].length <= Terms.MAX_LENGTH) out.add(t.text);
    return out;
  }

  /** Distinct trigrams of a term. @param {string} term @returns {string[]} */
  static grams(term) {
    const cps = [...` ${term} `];
    /** @type {Set<string>} */ const out = new Set();
    for (let i = 0; i + 3 <= cps.length; i++) out.add(cps.slice(i, i + 3).join(''));
    return [...out];
  }

  /** Dice coefficient from the shared trigram count. @param {number} shared @param {number} a @param {number} b */
  static dice(shared, a, b) {
    return a + b === 0 ? 0 : (2 * shared) / (a + b);
  }
}
