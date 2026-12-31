import { SearchError } from './errors.js';
import { TextFold } from './text-fold.js';

/**
 * Turns user input into a safe FTS5 MATCH expression. Supported: words (AND), "quoted phrases",
 * `-word` to exclude, field queries (`title:foo`, `body:"bar baz"`, `-tags:x`) on the columns
 * `title`, `body` and `tags`, and prefix matching on the last word so results appear while typing.
 * Every token is folded like the indexed text and quoted, so FTS5 syntax in the input cannot break
 * the query. The index's vocabulary adds synonym alternatives and drops stop-words; a corrector,
 * when given, replaces a word the index does not hold with the closest words it does.
 *
 * @typedef {object} ParsedQuery
 * @property {string} match          FTS5 expression, empty when the input had no usable terms.
 * @property {{ text: string, prefix: boolean }[]} terms   Positive terms, for highlighting.
 * @property {{ from: string, to: string }|null} corrected  Positive words before and after typo correction; null when nothing was corrected.
 *
 * @typedef {object} Corrector
 * @property {(term: string, prefix: boolean) => boolean} known   Does the index hold this term (as a prefix of one, when `prefix`)?
 * @property {(term: string) => string[]} closest                 The closest terms the index holds, best first.
 *
 * @typedef {object} ParseOptions
 * @property {{ isStop(folded: string): boolean, synonyms: Map<string, string[]> }} [vocabulary]
 * @property {Corrector|null} [corrector]
 * @property {(folded: string) => string[]} [open]  The index's {@link import('./analyzer.js').Analyzer.open}, for the unfinished last word.
 */
export class QueryParser {
  static MAX_TERMS = 32;
  static FIELDS = /** @type {const} */ (['title', 'body', 'tags']);
  /** Words shorter than this are never corrected: too many neighbours. */
  static MIN_CORRECT = 3;

  /**
   * @param {string} input
   * @param {(folded: string) => string} [term]  The index's term function (stemming).
   * @param {ParseOptions} [options]
   * @returns {ParsedQuery}
   */
  static parse(input, term = (w) => w, { vocabulary, corrector = null, open = () => [] } = {}) {
    if (input.length > 500) throw new SearchError('INVALID_QUERY', 'query is longer than 500 characters');
    const parts = [...input.matchAll(/(-?)(?:([A-Za-z][A-Za-z0-9_]*):)?"([^"]*)"|(-?)(?:([A-Za-z][A-Za-z0-9_]*):)?(\S+)/g)]
      .map((m) => {
        const raw = m[3] ?? m[6];
        const field = (m[2] ?? m[5])?.toLowerCase() ?? null;
        if (field !== null && !QueryParser.FIELDS.includes(/** @type {any} */ (field))) throw new SearchError('INVALID_QUERY', `unknown field "${m[2] ?? m[5]}"; fields are ${QueryParser.FIELDS.join(', ')}`);
        const folded = TextFold.tokens(TextFold.fold(raw)).map((t) => t.text);
        return { neg: (m[1] || m[4]) === '-', quoted: m[3] !== undefined, field, folded, words: folded.map(term) };
      })
      .filter((p) => p.words.length);
    const last = parts.length - 1;
    const tagged = parts.map((p, i) => ({ ...p, single: !p.quoted && p.words.length === 1, prefix: i === last && !p.quoted && !p.neg }));
    const positives = tagged.filter((p) => !p.neg);
    const negatives = tagged.filter((p) => p.neg);
    if (positives.reduce((n, p) => n + p.words.length, 0) > QueryParser.MAX_TERMS) throw new SearchError('INVALID_QUERY', `at most ${QueryParser.MAX_TERMS} terms`);
    if (!positives.length && negatives.length) throw new SearchError('INVALID_QUERY', 'a query cannot consist of exclusions only; add at least one word to search for');
    if (!positives.length) return { match: '', terms: [], corrected: null };

    // Stop-words go, unless nothing else is left to search for.
    const kept = vocabulary ? positives.filter((p) => !(p.single && vocabulary.isStop(p.folded[0]))) : positives;
    const searched = kept.length ? kept : positives;

    /** @type {{ text: string, prefix: boolean }[]} */ const terms = [];
    /** @type {string[]} */ const from = [];
    /** @type {string[]} */ const to = [];
    let corrected = false;
    const exprs = searched.map((p) => {
      const words = p.words.join(' ');
      from.push(words);
      /** @type {string[]} */ let alts = [`"${words}"${p.prefix ? '*' : ''}`];
      const stems = p.prefix ? open(p.folded[p.folded.length - 1]).filter((s) => s !== p.words[p.words.length - 1]) : [];
      for (const s of stems) {
        alts.push(`"${[...p.words.slice(0, -1), s].join(' ')}"`);
        terms.push({ text: s, prefix: false });
      }
      let shown = words;
      if (p.single && corrector && p.folded[0].length >= QueryParser.MIN_CORRECT && !/^\d+$/.test(p.words[0]) && !corrector.known(p.words[0], p.prefix) && !stems.some((s) => corrector.known(s, false))) {
        const closest = corrector.closest(p.words[0]);
        if (closest.length) { alts = closest.map((c) => `"${c}"`); terms.length -= stems.length; shown = closest[0]; corrected = true; for (const c of closest) terms.push({ text: c, prefix: false }); }
      }
      to.push(shown);
      for (const w of p.words) terms.push({ text: w, prefix: p.prefix });
      if (p.single) {
        for (const syn of vocabulary?.synonyms.get(p.words[0]) ?? []) {
          if (!alts.includes(syn)) alts.push(syn);
          for (const w of syn.slice(1, -1).split(' ')) terms.push({ text: w, prefix: false });
        }
      }
      const expr = alts.length > 1 ? `(${alts.join(' OR ')})` : alts[0];
      return p.field ? `${p.field} : ${expr}` : expr;
    });
    const nots = negatives.map((p) => `NOT ${p.field ? `${p.field} : ` : ''}"${p.words.join(' ')}"`);
    return { match: [exprs.join(' AND '), ...nots].join(' '), terms, corrected: corrected ? { from: from.join(' '), to: to.join(' ') } : null };
  }
}
