import { Config } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Database } from './db.js';
import { SearchService } from './domain/search-service.js';
import { SearchApi } from './http/search-api.js';
import { DocumentStore } from './store/document-store.js';
import { IndexStore } from './store/index-store.js';
import { ContentSync } from './sync/content-sync.js';
import { OptimizeScheduler } from './workers/optimize-scheduler.js';

/** Composition root: wires configuration, storage, domain and HTTP, and owns the process lifecycle. */
export class Application {
  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.indexes = new IndexStore(this.db);
    this.documents = new DocumentStore(this.db);
    this.service = new SearchService({ db: this.db, indexes: this.indexes, documents: this.documents, options: config });
    this.contentSync = config.contentSync ? new ContentSync({ service: this.service, target: config.contentSync, hookSecret: config.syncHookSecret }) : null;
    /** @type {OptimizeScheduler|null} */
    this.optimizer = null;
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    const api = new SearchApi({ config, audit: this.audit, service: this.service, contentSync: this.contentSync, indexes: this.indexes, documents: this.documents, db: this.db, version: this.version });
    const app = await api.build();
    this.app = app;
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => this.app?.close(),
        () => this.optimizer?.stop(),
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.audit.start();
    this.optimizer = new OptimizeScheduler({ service: this.service, hours: config.ftsOptimizeHours, logger: app.log, audit: this.audit });
    this.optimizer.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, indexes: this.indexes.all().length, documents: this.documents.total() }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    if (process.send) process.send('ready'); // PM2 wait_ready
  }
}
