# atc-search

Full-text search over your own data, without an external engine: named indexes, bulk-indexed documents, BM25-ranked queries with field weights and field queries, synonyms, stop-words and opt-in typo correction, attribute filters with numeric ranges and facet counts, highlighted results in the original spelling, type-ahead suggestions. Case, diacritics and the Turkish dotted/dotless i are folded, so `kirmizi` finds `Kırmızı`. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`. Storage and search are SQLite with FTS5 via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set SEARCH_API_KEYS
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-search .
docker run -p 3010:3010 -v atc-search-data:/data --env-file .env atc-search
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **An index** (`products`, `articles`) holds documents and carries ranking `weights` for `title`, `body` and `tags` plus a list of `facets` keys that UIs offer as filter groups.
- **A document** is `{ id, title, body?, tags?, attrs?, url? }`. Title, body and tags are searched; tags and every scalar in `attrs` (array elements included) are exact-match keys for filters and facets. Documents are upserted in batches of up to `MAX_BATCH`, each request one transaction.
- **A search** takes words (AND), `"phrases"`, `-exclusions` and field queries (`title:foo`, `body:"bar baz"`, `-tags:x`; another field name is `400 INVALID_QUERY`, and so is a query of exclusions only: there is nothing to exclude from); the last word matches as a prefix so results appear while typing (in a `tr` index also when a suffix is half typed: `kitapl` finds `kitaplar`). Ranking is weighted BM25, ties newest first; `sort=newest|oldest` and an empty query browse. Filters are AND across keys and OR within a key; `gte:`, `lte:`, `gt:`, `lt:` and `between:` values are numeric ranges on number attributes. Facets count values over the matched set.
- **Vocabulary per index**: synonym groups (a query word matches every entry of its groups) and stop-words (dropped from queries unless nothing else is left), both applied at query time, at most 1 000 entries each. **Typo correction** (`typo=true`, or the index's `typoTolerance`) replaces a query word the index does not hold with its closest indexed terms (trigram Dice >= 0.6, at most 3) and reports `corrected: { from, to }`.
- **Folding**: text is indexed and matched after lower-casing, removing diacritics and unifying `ı/İ/i`; highlights mark the original text and are HTML-escaped around `<mark>`.
- **Keys** are `id:secret[:role[:indexes]]`: the platform roles `read` / `write` / `readwrite` (default) / `admin` (does everything `readwrite` does); an index scope hides and protects every other index. A key without the role gets `403 FORBIDDEN` before the body is validated.

## Boundaries

**Purpose:** full-text search over documents other services index into it.

**Responsibilities:** index and document CRUD; BM25-ranked search with highlights and facets; prefix suggestions.

**Non-responsibilities:** not the system of record for indexed documents — the owning service's own database stays authoritative; search only holds a denormalized copy for querying, and losing it never loses data. Not a general analytics or aggregation engine beyond facet counts.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database, cached 10 s); service identity (version, API version, capabilities, schema version, service-core version). |
| POST | `/v1/indexes` | write | `{ name, description?, weights?, facets?, language? }` → `201 { index }`. `language: "tr"` stems Turkish suffixes. |
| GET | `/v1/indexes`, `/v1/indexes/:name` | read | Visible indexes with document counts; one index. |
| PATCH / DELETE | `/v1/indexes/:name` | write | `{ description?, weights?, facets?, language?, typoTolerance? }` (a new language reindexes in place); delete with its documents. |
| PUT | `/v1/indexes/:name/synonyms` | write | `{ groups: [["tv", "televizyon"], ...] }` replaces the synonym groups (≤ 1 000, else `413 BATCH_TOO_LARGE`) → `{ index }`. |
| PUT | `/v1/indexes/:name/stopwords` | write | `{ words: ["ve", ...] }` replaces the stop-words (≤ 1 000, else `413`) → `{ index }`. |
| POST | `/v1/indexes/:name/optimize` | admin | FTS5 `optimize` (the full-text table is shared, so every index) plus this index's trigram vacuum → `{ index, terms, trigrams, durationMs }`. |
| GET | `/v1/indexes/:name/integrity` | admin | FTS5 `integrity-check` → `{ index, status: ok\|corrupted, message }`. |
| POST | `/v1/indexes/:name/clear` | write | Remove every document, keep the index → `{ removed }`. |
| PUT | `/v1/indexes/:name/documents` | write | `{ documents: [...] }` upsert → `{ created, updated }`. |
| GET | `/v1/indexes/:name/documents` | read | Browse, unranked, keyset-paged (`limit`, `cursor`), no depth limit; takes the search grammar `q`, `facets=a,b`, `filter.<key>` (one shared schema, `FilterGrammar`). Without `q`: newest first over `(updatedAt, id)`; with `q`: matching documents by id. `{ items, total, query, corrected, facets, nextCursor }`. |
| GET / DELETE | `/v1/indexes/:name/documents/:id` | read / write | One document; delete. |
| GET | `/v1/indexes/:name/search` | read | `q`, `limit`, `cursor`, `highlight`, `typo`, `facets=a,b`, `sort`, `filter.<key>=v1,v2` (one parameter is comma-split; repeat it, `filter.size=M,L&filter.size=XL`, to pass whole values), `filter.<key>=gte:10` / `between:10,20` ranges. Unknown parameters are `400 VALIDATION_FAILED`. |
| POST | `/v1/indexes/:name/search` | read | `{ q?, filters?, facets?, limit?, cursor?, highlight?, typo?, sort? }`, same result: `{ total, items, nextCursor, facets, query, corrected }`. |
| GET | `/v1/indexes/:name/suggest` | read | `q`, `limit` → titles that hold every typed word, the last one as a prefix. |
| POST | `/v1/sync/content/:namespace` | write | Mirror the newest published atc-content release of a namespace into `content-<namespace>`. |
| POST | `/v1/hooks/webhook-out` | none (signed) | Release events from atc-webhook-out trigger the same sync. |
| GET | `/v1/stats` | read | Indexes, documents, searches since start, database size, content sync state per index. |
| GET | `/metrics` | read, without index scopes | Prometheus text. It names every index, so a scoped key gets `403`. |

Error codes: `VALIDATION_FAILED`, `INVALID_JSON`, `INVALID_DOCUMENT`, `INVALID_QUERY`, `INVALID_CURSOR` (400); `UNAUTHORIZED`, `INVALID_SIGNATURE` (401); `FORBIDDEN` (403); `INDEX_NOT_FOUND`, `DOCUMENT_NOT_FOUND`, `NAMESPACE_NOT_FOUND`, `NOT_FOUND` (404); `INDEX_EXISTS`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `BATCH_TOO_LARGE`, `DOCUMENT_TOO_LARGE` (413); `RATE_LIMITED` (429); `UPSTREAM_FAILED` (502); `SYNC_DISABLED`, `HOOK_DISABLED` (503). Full contract: [openapi.yaml](openapi.yaml).

### Index and search in two calls

```bash
curl -s -X PUT http://localhost:3010/v1/indexes/products/documents -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "documents": [{ "id": "p1", "title": "Kırmızı Yazlık Elbise", "body": "Pamuklu, hafif.", "tags": ["yaz"], "attrs": { "brand": "Mavi", "color": "red" } }] }'
curl -s "http://localhost:3010/v1/indexes/products/search?q=kirmizi&highlight=true&facets=brand" -H "Authorization: Bearer $KEY"
```

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Search results use the same shape (`items` are the hits) plus `total`, `facets` and `query`; their `nextCursor` encodes an offset into the ranked result and ends at `MAX_OFFSET` (default 10 000) hits, a documented exception to keyset paging, since a ranked result has no natural key order. Browsing an index (`GET /documents`) is keyset-paged with no depth limit (newest first, or by id when `q` is given; the cursor continues only its own order); use it to walk a whole index or a filtered part of it. Every cursor is opaque; an edited one is `400 INVALID_CURSOR`. The index list, stats and suggestions are complete lists (`nextCursor: null`). Document ids are the caller's own natural keys.
- Index creation, index clear and content sync honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`.

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md), including a [site search integration](examples/integration.md) with backend endpoint and debounced client.

## Configuration

All settings come from environment variables and are validated at startup. See [.env.example](.env.example). Required: `SEARCH_API_KEYS`.

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

| Variable | Default | Meaning |
|---|---|---|
| `FTS_OPTIMIZE_HOURS` | `0` (off) | Every this many hours (1-720) run FTS5 `optimize` and rebuild every index's typo-correction term rows. Synchronous: it holds the database while it runs. |

Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`; `30s` and the other duration forms are accepted) is how long the audit backlog may keep being delivered after SIGTERM. The force-exit budget is 5 000 + `CONTENT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 = 25 000 ms by default; PM2's `kill_timeout` (30 000) must stay above it, see [docs/READINESS.md](docs/READINESS.md).

## Security notes

- API keys compared in constant time; per-key rate limit; read/write roles checked before body validation; index scoping on every endpoint that names an index, including listings and stats.
- User queries are tokenised and quoted before reaching FTS5: no operator or wildcard from the input runs as syntax; column filters are only the three known fields (`title`, `body`, `tags`), written by the parser, any other name is refused. Synonyms and stop-words are folded and quoted the same way.
- Content sync: the atc-content body is read with a byte cap, its shape and release number are validated before use, and an id that would pass 200 characters fails the sync instead of being truncated. A text over `MAX_DOC_BYTES` is left out, reported in the answer (`oversized`) and counted in `search_content_sync_oversized_total`.
- Highlights are HTML-escaped; only the `<mark>` tags are markup.
- Documents are bounded (`MAX_DOC_BYTES`, `MAX_ATTRS`), batches bounded (`MAX_BATCH`), pages and paging depth bounded (`MAX_PAGE`, `MAX_OFFSET`), bodies capped (`BODY_LIMIT`); unknown fields rejected.
- `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on every response; container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config` | `src/config.js` | Validated environment, key roles and index scopes |
| `Database` | `src/db.js` | SQLite connection, FTS5 table, migrations, transactions |
| `IndexStore`, `DocumentStore` | `src/store/` | Index definitions; documents with their full-text and attribute rows, search SQL |
| `SearchService` | `src/domain/search-service.js` | Index lifecycle, document validation, batch upsert, search, facets, suggestions |
| `QueryParser`, `TextFold`, `Highlighter` | `src/domain/` | Safe FTS5 expressions (field queries, synonyms, stop-words, typo correction), folding, marks and snippets |
| `Vocabulary`, `Terms`, `Filters` | `src/domain/` | Synonym and stop-word lists; terms, trigrams and Dice similarity; equality and numeric range filters |
| `ContentSync` | `src/sync/content-sync.js` | Mirror of atc-content releases, release ordering, sync state |
| `OptimizeScheduler` | `src/workers/optimize-scheduler.js` | Scheduled FTS optimize and trigram vacuum (`FTS_OPTIMIZE_HOURS`) |
| `SearchApi`, `ApiKeyAuth`, `Schemas`, `FilterGrammar`, `Views` | `src/http/` | Fastify routes, roles and scopes, shapes; `FilterGrammar` is the one querystring grammar (`q`, `facets`, `filter.<key>`) of search and browse |

## Out of scope by design

- Fuzzy matching beyond one correction pass: typo correction looks at whole query words with no hit (trigram similarity, at most three alternatives); it does not rank near-misses inside a result, and words shorter than three letters are never corrected.
- Geo and date ranges: numeric ranges cover numbers; index dates as epoch numbers to range over them; bucket places into strings (`city`).
- Per-document permissions: use one index per audience, or filter by an `audience` attribute from a trusted backend.
- Stemming beyond Turkish, and dictionary-based stemming: the `tr` analyzer is rule-based (case, possessive and plural suffixes, with a vowel-harmony check as far as folded text allows) and approximate; other languages use folding and prefix matching.
- Mirrors of services other than atc-content: other data is pushed by its owner through `PUT /documents`.
- Cluster / replication: one process per database file; split indexes across instances to scale.

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process owns one SQLite file (`instances: 1`). Every write (upsert, delete, clear, remove-index)
runs inside a `BEGIN IMMEDIATE` transaction, so two processes sharing one file would have correct,
serialized writes — there's no read-then-write race like `atc-shortlink`'s redirect path. What would not
be consistent is metrics: every "searches" number this service reports (`/metrics`, `/v1/stats`,
per-index counts) comes from one process-local counter with no durable backing at all, so it resets
on restart and would split unreconciled across two instances. See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

## Observability

Requests are logged with `reqId` (accepts or generates `X-Request-Id`) and `traceId`/`spanId` (a
trusted inbound `traceparent`, gated on `TRUSTED_PROXIES`, continues the caller's trace with a fresh
span-id for this hop; see [OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md)). `/health` is a static check; `/ready` pings the database, cached for 10s.
Unlike `atc-ratelimit`, there is no durable table backing search-query counts — `search_queries_total`
and `searchesSinceStart` are the same in-memory counter everywhere they appear. See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The state to protect is the SQLite file at `DB_PATH` (default `./data/search.db`, plus WAL sidecars
while running) — the FTS5 full-text index lives inside the same file as ordinary shadow tables, so a
plain file copy captures everything with no separate re-indexing step. Use `stack backup`/
`stack restore` from the workspace root (see `atc-stack/docs/UPGRADE.md`) to snapshot and restore this
consistently alongside the rest of the stack. On every start, before applying a pending migration
to an existing database, the service itself also snapshots the file to
`DB_PATH.pre-v<N>-<timestamp>` (directory overridable with `DB_BACKUP_DIR`) — a manual last resort
if `stack restore` is unavailable.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade) and run the previous
version of this service against it.

See [docs/READINESS.md](docs/READINESS.md) for the full contract.

## License

MIT, see [LICENSE](LICENSE).
