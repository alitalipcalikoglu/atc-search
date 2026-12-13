import { SearchService } from '../domain/search-service.js';

/** @typedef {import('../types.js').IndexRow} IndexRow */

/** Response shapes. */
export class Views {
  /** @param {number|null} t */
  static iso(t) {
    return t === null ? null : new Date(Number(t)).toISOString();
  }

  /**
   * @param {IndexRow} i
   * @param {{ documents: number, lastIndexedAt: number }} [stats]
   * @param {number} [searches]
   */
  static index(i, stats, searches = 0) {
    return {
      name: i.name, description: i.description, weights: JSON.parse(i.weights), facets: /** @type {string[]} */ (JSON.parse(i.facets)), language: i.language,
      synonyms: /** @type {string[][]} */ (JSON.parse(i.synonyms)), stopwords: /** @type {string[]} */ (JSON.parse(i.stopwords)), typoTolerance: i.typo_tolerance === 1,
      documents: stats?.documents ?? 0, lastIndexedAt: stats ? Views.iso(stats.lastIndexedAt) : null, searchesSinceStart: searches,
      sync: Views.sync(i),
      createdBy: i.created_by, createdAt: Views.iso(i.created_at), updatedAt: Views.iso(i.updated_at),
    };
  }

  /**
   * Content mirror state of an index; null for an index the content sync does not write.
   * `lagSeconds` is the time from the release's publication in atc-content to its mirroring here.
   * @param {IndexRow} i
   */
  static sync(i) {
    if (i.sync_release === null || i.synced_at === null) return null;
    const syncedAt = Number(i.synced_at);
    return { release: Number(i.sync_release), syncedAt: Views.iso(syncedAt), lagSeconds: i.sync_published_at === null ? null : Math.max(0, Math.round((syncedAt - Number(i.sync_published_at)) / 1000)) };
  }

  static document = SearchService.view;
}
