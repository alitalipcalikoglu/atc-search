/**
 * Runs `SearchService.optimizeAll()` (FTS5 optimize plus the trigram vacuum of every index) every
 * `FTS_OPTIMIZE_HOURS` hours. The run is synchronous SQLite work: it never overlaps a request
 * handler and has nothing in flight to wait for at shutdown, so stopping only clears the timer.
 * Each run is logged and forwarded to the audit service as `atc-search.fts.optimize`.
 */
export class OptimizeScheduler {
  /**
   * @param {object} o
   * @param {{ optimizeAll(): { indexes: number, durationMs: number } }} o.service
   * @param {number} o.hours  0 = off.
   * @param {{ info(obj: object, msg: string): void, error(obj: object, msg: string): void }} o.logger
   * @param {{ record(e: object): boolean }|undefined} [o.audit]
   * @param {typeof setInterval} [o.setInterval]
   * @param {typeof clearInterval} [o.clearInterval]
   */
  constructor({ service, hours, logger, audit, setInterval: set = setInterval, clearInterval: clear = clearInterval }) {
    this.service = service;
    this.hours = hours;
    this.logger = logger;
    this.audit = audit;
    this.set = set;
    this.clear = clear;
    /** @type {ReturnType<typeof setInterval>|null} */
    this.timer = null;
    /** Completed and failed runs since start. */
    this.runs = { ok: 0, failed: 0 };
  }

  start() {
    if (!this.hours || this.timer) return;
    this.timer = this.set(() => this.run(), this.hours * 3_600_000);
    this.timer.unref?.();
  }

  /** One run now; never throws (a failed run is logged and counted). */
  run() {
    try {
      const r = this.service.optimizeAll();
      this.runs.ok++;
      this.logger.info(r, 'scheduled FTS optimize done');
      this.audit?.record({ action: 'atc-search.fts.optimize', outcome: 'success', actor: { type: 'system', id: 'optimize-scheduler' }, target: { type: 'fts', id: 'documents_fts' }, meta: r });
      return r;
    } catch (err) {
      this.runs.failed++;
      this.logger.error({ err }, 'scheduled FTS optimize failed');
      return null;
    }
  }

  stop() {
    if (this.timer) this.clear(this.timer);
    this.timer = null;
  }
}
