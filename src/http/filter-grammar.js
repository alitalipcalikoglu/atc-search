import { Filters } from '../domain/filters.js';

/**
 * The query-string grammar search and browse share: `q`, `facets=a,b` and `filter.<key>=...`
 * (comma-split once, or repeated for literal values; ranges `gte:`, `lte:`, `gt:`, `lt:`,
 * `between:A,B`; see {@link Filters}). One schema and one reader, so the two routes cannot drift:
 * {@link query} builds a route's querystring schema (unknown parameters are refused), {@link read}
 * turns the validated query into the domain's `{ q, filters, facets }`.
 */
export class FilterGrammar {
  /** `filter.<attribute key>`; the key grammar is {@link Filters.KEY}. */
  static FILTER_PARAM = '^filter\\.[a-zA-Z][a-zA-Z0-9_.-]{0,63}$';
  static filterValue = { anyOf: [{ type: 'string', maxLength: 2000 }, { type: 'array', maxItems: Filters.MAX_VALUES, items: { type: 'string', maxLength: 2000 } }] };
  static properties = { q: { type: 'string', maxLength: 500 }, facets: { type: 'string', maxLength: 1000 } };
  /** Most `filter.<key>` parameters in one request (the POST body allows the same 20 keys). */
  static MAX_FILTERS = 20;

  /**
   * Querystring schema: the shared grammar plus the route's own parameters.
   * @param {Record<string, object>} own
   */
  static query(own) {
    return {
      type: 'object', additionalProperties: false, maxProperties: Object.keys(FilterGrammar.properties).length + Object.keys(own).length + FilterGrammar.MAX_FILTERS,
      properties: { ...FilterGrammar.properties, ...own },
      patternProperties: { [FilterGrammar.FILTER_PARAM]: FilterGrammar.filterValue },
    };
  }

  /**
   * @param {Record<string, string|string[]|undefined>} raw  A query validated by a {@link query} schema.
   * @returns {{ q: string, filters: Record<string, string[]>, facets: string[]|undefined }}
   */
  static read(raw) {
    const q = typeof raw.q === 'string' ? raw.q : '';
    const facets = typeof raw.facets === 'string' && raw.facets !== '' ? raw.facets.split(',') : undefined;
    return { q, filters: Filters.fromQuery(raw), facets };
  }
}
