import { SearchError } from './errors.js';

/**
 * Attribute filters of a search. Equality values are exact strings (OR within a key, AND across
 * keys). A value written `gte:10`, `lte:10`, `gt:10`, `lt:10` or `between:10,20` is a numeric range
 * on the key's number values; the ranges of one key are intersected and ANDed with its equality
 * values. A document matches a range when one of its numbers for the key falls inside it.
 *
 * @typedef {{ lo: number, loInc: boolean, hi: number, hiInc: boolean }} Range
 * @typedef {{ eq: Record<string, string[]>, ranges: Record<string, Range> }} ParsedFilters
 */
export class Filters {
  static KEY = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
  static MAX_VALUES = 50;
  static OPERATOR = /^(gte|lte|gt|lt|between):/;
  static NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

  /** True when the value is written as a range (the operator prefix decides, the number is checked later). @param {string} value */
  static isRange(value) {
    return Filters.OPERATOR.test(value);
  }

  /**
   * One range value to its interval.
   * @param {string} key @param {string} value
   * @returns {Range}
   */
  static range(key, value) {
    const m = /^(gte|lte|gt|lt|between):(.*)$/.exec(value);
    const bad = () => new SearchError('INVALID_QUERY', `filter "${key}": "${value}" is not a range; use gte:N, lte:N, gt:N, lt:N or between:A,B with numbers`);
    if (!m) throw bad();
    const num = (/** @type {string} */ s) => { const t = s.trim(); if (!Filters.NUMBER.test(t)) throw bad(); const n = Number(t); if (!Number.isFinite(n)) throw bad(); return n; };
    const all = { lo: -Number.MAX_VALUE, loInc: true, hi: Number.MAX_VALUE, hiInc: true };
    switch (m[1]) {
      case 'gte': return { ...all, lo: num(m[2]) };
      case 'gt': return { ...all, lo: num(m[2]), loInc: false };
      case 'lte': return { ...all, hi: num(m[2]) };
      case 'lt': return { ...all, hi: num(m[2]), hiInc: false };
      default: {
        const parts = m[2].split(',');
        if (parts.length !== 2) throw bad();
        const [lo, hi] = parts.map(num);
        if (lo > hi) throw new SearchError('INVALID_QUERY', `filter "${key}": between needs the lower bound first`);
        return { ...all, lo, hi };
      }
    }
  }

  /** Intersection of two intervals. @param {Range} a @param {Range} b @returns {Range} */
  static intersect(a, b) {
    const lo = a.lo > b.lo ? a : b.lo > a.lo ? b : { lo: a.lo, loInc: a.loInc && b.loInc };
    const hi = a.hi < b.hi ? a : b.hi < a.hi ? b : { hi: a.hi, hiInc: a.hiInc && b.hiInc };
    return { lo: lo.lo, loInc: lo.loInc, hi: hi.hi, hiInc: hi.hiInc };
  }

  /**
   * Validated filters from the POST form (`{ key: [values] }`) or {@link fromQuery}.
   * @param {Record<string, string[]|string>|undefined} filters
   * @returns {ParsedFilters}
   */
  static parse(filters) {
    /** @type {ParsedFilters} */ const out = { eq: {}, ranges: {} };
    for (const [k, v] of Object.entries(filters ?? {})) {
      if (!Filters.KEY.test(k) && k !== 'tags') throw new SearchError('INVALID_QUERY', `filter "${k}" is not a valid attribute key`);
      const values = (Array.isArray(v) ? v : [v]).map(String).filter((x) => x !== '');
      if (values.length > Filters.MAX_VALUES) throw new SearchError('INVALID_QUERY', `filter "${k}" has more than ${Filters.MAX_VALUES} values`);
      const eq = [];
      for (const value of values) {
        if (!Filters.isRange(value)) { eq.push(value); continue; }
        const r = Filters.range(k, value);
        out.ranges[k] = Object.hasOwn(out.ranges, k) ? Filters.intersect(out.ranges[k], r) : r;
      }
      if (eq.length) out.eq[k] = eq;
    }
    return out;
  }

  /**
   * `filter.<key>` query parameters to the POST form. A parameter given once is split on commas
   * (`filter.color=red,blue`) unless it is a range (`filter.price=between:10,20`); a parameter
   * repeated (`filter.color=red&filter.color=a,b`) keeps every occurrence as one literal value, the
   * way to filter on a value that contains a comma.
   * @param {Record<string, string|string[]|undefined>} query
   * @returns {Record<string, string[]>}
   */
  static fromQuery(query) {
    /** @type {Record<string, string[]>} */ const out = {};
    for (const [k, v] of Object.entries(query)) {
      if (!k.startsWith('filter.') || v === undefined) continue;
      out[k.slice(7)] = Array.isArray(v) ? v : Filters.isRange(v) ? [v] : v.split(',');
    }
    return out;
  }
}
