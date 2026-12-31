import { FilterGrammar } from './filter-grammar.js';

/** JSON Schemas for the HTTP surface. Document contents are validated in the domain layer. */
export class Schemas {
  static name = { type: 'string', pattern: '^[a-z0-9]+([.\\-_][a-z0-9]+)*$', maxLength: 80 };
  static docId = { type: 'string', minLength: 1, maxLength: 200 };
  /** For a new record: `.` and `..` are refused, because clients resolve them away in a path, and `DELETE .../..` then deletes the parent. */
  static newDocId = { ...Schemas.docId, not: { enum: ['.', '..'] } };
  static description = { type: 'string', maxLength: 500 };
  static weights = { type: 'object', additionalProperties: false, properties: { title: { type: 'number' }, body: { type: 'number' }, tags: { type: 'number' } } };
  static facets = { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 64 } };
  static limit = { type: 'string', pattern: '^([1-9]|[1-9][0-9]|[1-9][0-9][0-9]|1000)$' };
  /** Opaque core cursor (search offset or browse keyset position); the position holds a document id, up to 1 200 bytes of JSON. */
  static cursor = { type: 'string', minLength: 1, maxLength: 2048 };
  static sort = { type: 'string', enum: ['relevance', 'newest', 'oldest'] };

  /**
   * @param {string[]} required
   * @param {Record<string, object>} properties
   */
  static body(required, properties) {
    return { type: 'object', additionalProperties: false, required, properties };
  }

  static language = { type: 'string', enum: ['none', 'tr'] };
  static createIndex = Schemas.body(['name'], { name: Schemas.name, description: Schemas.description, weights: Schemas.weights, facets: Schemas.facets, language: Schemas.language, typoTolerance: { type: 'boolean' } });
  static patchIndex = { type: 'object', additionalProperties: false, minProperties: 1, properties: { description: Schemas.description, weights: Schemas.weights, facets: Schemas.facets, language: Schemas.language, typoTolerance: { type: 'boolean' } } };
  /** The 1 000-entry caps are checked in the domain (`413 BATCH_TOO_LARGE`), not here (which would answer 400). */
  static synonyms = Schemas.body(['groups'], { groups: { type: 'array', items: { type: 'array', minItems: 2, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 100 } } } });
  static stopwords = Schemas.body(['words'], { words: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 100 } } });
  static upsert = Schemas.body(['documents'], { documents: { type: 'array', minItems: 1, maxItems: 10_000, items: { type: 'object', required: ['id', 'title'], properties: { id: Schemas.newDocId, title: { type: 'string' }, body: { type: 'string' }, tags: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 100 } }, attrs: { type: 'object' }, url: { type: 'string', maxLength: 2048 } }, additionalProperties: false } } });
  static searchBody = Schemas.body([], {
    q: { type: 'string', maxLength: 500 }, filters: { type: 'object', maxProperties: 20, additionalProperties: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 200 } } },
    facets: Schemas.facets, limit: { type: 'integer', minimum: 1, maximum: 1000 }, cursor: Schemas.cursor, highlight: { type: 'boolean' }, sort: Schemas.sort, typo: { type: 'boolean' },
  });

  static namespaceParams = { type: 'object', properties: { namespace: { type: 'string', pattern: '^[a-z0-9]+([.\\-_][a-z0-9]+)*$', maxLength: 64 } }, required: ['namespace'] };
  static nameParams = { type: 'object', properties: { name: Schemas.name }, required: ['name'] };
  static docParams = { type: 'object', properties: { name: Schemas.name, id: Schemas.docId }, required: ['name', 'id'] };
  /** GET form: `?q=&limit=&cursor=&highlight=true&typo=true&facets=a,b&sort=&filter.<key>=v1,v2` (a repeated `filter.<key>` arrives as an array). */
  static searchQuery = FilterGrammar.query({ limit: Schemas.limit, cursor: Schemas.cursor, highlight: { type: 'string', enum: ['true', 'false'] }, typo: { type: 'string', enum: ['true', 'false'] }, sort: Schemas.sort });
  static suggestQuery = { type: 'object', additionalProperties: false, required: ['q'], properties: { q: { type: 'string', minLength: 1, maxLength: 200 }, limit: Schemas.limit } };
  /** Browse: the search grammar (`q`, `facets`, `filter.<key>`) with a keyset cursor, unranked. */
  static browseQuery = FilterGrammar.query({ limit: Schemas.limit, cursor: Schemas.cursor });
}
