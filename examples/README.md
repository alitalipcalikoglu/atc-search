# search examples

Scenario-driven walkthroughs of every feature. Requests to `/v1/*` need `Authorization: Bearer <secret>` from `SEARCH_API_KEYS`. Base URL below is `http://localhost:3010`.

| Example | Shows |
|---|---|
| [Indexes](indexes.md) | Creating an index, field weights, facet keys, clearing and deleting |
| [Indexing documents](indexing.md) | Bulk upsert, the document shape, attributes and tags, all-or-nothing batches, keeping an index in sync |
| [Searching](searching.md) | Query syntax, ranking, prefix matching, Turkish and accented text, paging, keyset browse, sorting |
| [Filters and facets](filters-and-facets.md) | Attribute filters, arrays, facet counts over the matched set, a filter sidebar |
| [Highlights and snippets](highlights.md) | Marked titles and body snippets in the original spelling |
| [Suggestions](suggest.md) | Type-ahead on titles |
| [Site search integration](integration.md) | A backend endpoint and a client that debounces, handles errors and falls back |
| [API keys and roles](keys-and-roles.md) | Read, write, readwrite, admin; scoping a key to indexes; error codes |
| [Operations](operations.md) | Health, readiness, metrics, environment, PM2, Docker, backups, reindexing |
| [Audit events](audit-events.md) | Which write actions are forwarded to the audit service, event shape, configuration |
| [Turkish stemming](turkish-stemming.md) | `language: "tr"` indexes, what the stemmer strips, switching in place |
| [Mirror of atc-content](content-sync.md) | Published content releases kept in an index through atc-webhook-out events |
| [Synonyms and stop-words](synonyms-and-stopwords.md) | Synonym groups as OR alternatives, stop-words dropped from queries, limits |
| [Typo tolerance](typo-tolerance.md) | Correcting misspelled query words, `corrected`, per-request and per-index switch |
| [Field queries](field-queries.md) | `title:`, `body:"…"`, `-tags:` in the query, unknown fields |
| [Numeric range filters](numeric-filters.md) | `gte:`, `lte:`, `gt:`, `lt:`, `between:` on number attributes |
| [FTS maintenance](maintenance.md) | Optimize, trigram vacuum, integrity check, `FTS_OPTIMIZE_HOURS` |

Set up once for the examples:

```bash
export SEARCH=http://localhost:3010
export KEY=<a readwrite secret from SEARCH_API_KEYS>
alias scurl='curl -s -H "Authorization: Bearer $KEY" -H "Content-Type: application/json"'
```
