# Synonyms and stop-words

Each index keeps its own synonym groups and stop-words. Both are applied when a search runs, so changing them never reindexes anything and takes effect on the next query.

## Synonyms

```bash
scurl -X PUT $SEARCH/v1/indexes/products/synonyms -d '{
  "groups": [
    ["tv", "televizyon", "smart tv"],
    ["kot", "jean", "denim"]
  ]
}'
```

Response: the index, with `synonyms` as stored (entries trimmed, duplicates after folding dropped):

```json
{ "index": { "name": "products", "synonyms": [["tv", "televizyon", "smart tv"], ["kot", "jean", "denim"]], "stopwords": [], "typoTolerance": false, "…": "…" } }
```

A query word equal to an entry of a group (after folding, and stemming on a `tr` index) matches any entry of that group:

```bash
scurl "$SEARCH/v1/indexes/products/search?q=jean%20pantolon"
```

```json
{ "query": "(\"jean\" OR \"kot\" OR \"denim\") AND \"pantolon\"*", "total": 3, "…": "…" }
```

- A multi-word entry (`smart tv`) is matched as a phrase when another entry of its group is typed. Only single typed words look up groups: typing `smart tv` searches `smart` and `tv` as two words, and `tv` expands to its group.
- Groups are not chained: `a ~ b` and `b ~ c` do not make `a ~ c` unless one group holds all three.
- The typed word keeps its prefix matching (`jea` still finds `jean…`); synonyms match whole words.
- Field queries cover the whole group: `title:jean` becomes `title : ("jean"* OR "kot" OR "denim")`.
- Matched synonyms are highlighted too.

## Stop-words

```bash
scurl -X PUT $SEARCH/v1/indexes/products/stopwords -d '{ "words": ["ve", "ile", "için", "bir"] }'
```

`ahşap ve kırılmaz` now searches `ahşap AND kırılmaz`. Comparison is after folding, so `İLE` and `ile` are the same word.

- A query made only of stop-words (`ve`) is searched as typed, not turned into "everything".
- Words inside quoted phrases are kept: `"kot ve denim"` still needs the `ve`.
- Stop-words are dropped from queries only; documents are indexed with every word.

## Limits and errors

| Case | Answer |
|---|---|
| More than 1 000 groups or 1 000 stop-words | `413 BATCH_TOO_LARGE` |
| A group with fewer than 2 or more than 20 entries, an entry over 100 characters, an unknown field | `400 VALIDATION_FAILED` |
| A group whose entries are the same word after folding, an entry with no letters or digits, a stop-word that is not exactly one word | `400 INVALID_QUERY` |
| A `read` key | `403 FORBIDDEN` |

Each `PUT` replaces the whole list; send `[]` to remove every entry. Both calls are audited (`atc-search.synonyms.update`, `atc-search.stopwords.update`, with the entry count, not the words).
