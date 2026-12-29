# Audit events

Set both variables to forward events to the audit service (repository `atc-audit`); leave both empty to keep the service silent:

```
AUDIT_URL=http://10.0.0.5:3005
AUDIT_API_KEY=<the search key from AUDIT_API_KEYS, role write>
```

The key id becomes the event `source` on the audit side. Events are buffered in memory (up to 5 000), flushed every 2 seconds in batches of 200, retried with backoff and idempotent ids, and kept while the audit service refuses the key or cannot be reached; only events it finds invalid are dropped, with a log line. A request is never slowed down or failed by auditing.

## Actions

One event per completed write request, `outcome: "success"` for 2xx, `outcome: "denied"` when the key's role refused it (403). Failed validations and other errors are not audit events.

| Action | Request |
|---|---|
| `atc-search.index.create` | `POST /v1/indexes` |
| `atc-search.index.update` | `PATCH /v1/indexes/:name` |
| `atc-search.index.delete` | `DELETE /v1/indexes/:name` |
| `atc-search.index.clear` | `POST /v1/indexes/:name/clear` |
| `atc-search.content.sync` | `POST /v1/sync/content/:namespace` |
| `atc-search.documents.upsert` | `PUT /v1/indexes/:name/documents` |
| `atc-search.document.delete` | `DELETE /v1/indexes/:name/documents/:id` |
| `atc-search.synonyms.update` | `PUT /v1/indexes/:name/synonyms` (meta: group count) |
| `atc-search.stopwords.update` | `PUT /v1/indexes/:name/stopwords` (meta: word count) |
| `atc-search.index.optimize` | `POST /v1/indexes/:name/optimize` (meta: terms, durationMs) |
| `atc-search.index.integrity_check` | `GET /v1/indexes/:name/integrity` (meta: status); a read, audited because it is an operator action |
| `atc-search.fts.optimize` | the scheduled optimize (`FTS_OPTIMIZE_HOURS`), actor `{ type: "system", id: "optimize-scheduler" }` |

## Event shape

```json
{
  "id": "0f1a…",
  "at": "2026-09-17T10:00:00.000Z",
  "action": "atc-search.index.create",
  "outcome": "success",
  "actor": { "type": "apikey", "id": "atc-console" },
  "target": { "type": "…", "id": "…" },
  "ip": "203.0.113.7",
  "userAgent": "…",
  "requestId": "…",
  "meta": { "…": "…" }
}
```

`meta` carries a summary where useful: counts, or for `index.update` the names of the changed fields (`{ "fields": ["description", "facets"] }`), never their values, so free text an operator typed and secrets never appear in it. Query the audit service by `source=atc-search`, `actionPrefix=atc-search.` or by target to reconstruct what happened to an entity.
