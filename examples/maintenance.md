# FTS maintenance

Two operator actions, both for an `admin` key, both audited.

## Optimize

```bash
curl -s -X POST $SEARCH/v1/indexes/products/optimize -H "Authorization: Bearer $ADMIN_KEY"
```

```json
{ "index": "products", "terms": 18342, "trigrams": 120771, "durationMs": 412 }
```

- Runs FTS5 `optimize`, which merges the full-text b-trees into one. Every index lives in the same full-text table, so the merge covers all of them, whichever index the URL names.
- Rebuilds the named index's term and trigram rows (used by [typo tolerance](typo-tolerance.md)) from its documents: the trigram vacuum. `terms`/`trigrams` are the counts afterwards.
- One synchronous transaction: while it runs, writes wait and the process answers nothing else. On a large database run it at a quiet hour. Queries are faster afterwards on an index that saw many small writes.

### On a schedule

```
FTS_OPTIMIZE_HOURS=24
```

Every 24 hours (counted from start) the service runs the optimize and rebuilds the term rows of every index, logs `scheduled FTS optimize done` and records `atc-search.fts.optimize` in the audit log. `0` (default) is off. A failed run is logged and retried at the next interval.

## Integrity check

```bash
curl -s $SEARCH/v1/indexes/products/integrity -H "Authorization: Bearer $ADMIN_KEY"
```

```json
{ "index": "products", "status": "ok", "message": null }
```

`status: "corrupted"` carries SQLite's message. The check, too, covers the whole shared full-text table. To repair: restore the last backup (`stack restore`), or delete and reindex the affected indexes from the systems that own the data.

## Errors

| Case | Answer |
|---|---|
| A key without the `admin` role (`readwrite` included) | `403 FORBIDDEN`, audited as `denied` |
| An admin key scoped to other indexes | `403 FORBIDDEN` |
| Unknown index | `404 INDEX_NOT_FOUND` |
