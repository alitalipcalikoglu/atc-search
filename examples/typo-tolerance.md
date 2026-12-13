# Typo tolerance

A query word that no document of the index holds can be corrected to the closest words that do. Off by default; turn it on per request or per index.

```bash
scurl "$SEARCH/v1/indexes/products/search?q=kirmzi%20elbise&typo=true"
```

```json
{
  "total": 2,
  "query": "\"kirmizi\" AND \"elbise\"*",
  "corrected": { "from": "kirmzi elbise", "to": "kirmizi elbise" },
  "items": [ "…" ]
}
```

Show `corrected.to` as "Showing results for …". `corrected` is `null` when nothing was changed.

## How it works

- Every index keeps a table of its terms (as its analyzer stores them: folded, stemmed on `tr`) and their trigrams, written together with the documents.
- A positive, unquoted word of at least three letters that is not in that table (for the last word: no term starts with it) is replaced by the closest terms by trigram Dice similarity, at least 0.6, at most three, ORed: `kirmzi` → `"kirmizi"`.
- Words with hits, phrases, exclusions and numbers are never touched. `from`/`to` show the analyzed words, so on a `tr` index they are stems (`kitaplr` → `kitap`).
- Synonyms of the typed word still apply next to the corrections.

## Per index

```bash
scurl -X PATCH $SEARCH/v1/indexes/products -d '{ "typoTolerance": true }'
```

With the index setting on, every search corrects unless it sends `typo=false` (GET) or `"typo": false` (POST). Without it, only searches sending `typo=true` correct.

## Pitfalls

- Similarity is on spelling only: `dery` and `deri` share 2 of 4 trigrams (Dice 0.5), so a one-letter change in a four-letter word is often not corrected. Short words have few trigrams; that is why words under three letters are skipped.
- Correction costs one term lookup per word, and a trigram query for each word without a hit. It is cheap, but turn it on where people type (a search box), not for machine queries.
- The term table follows writes. `POST /v1/indexes/:name/optimize` (admin) rebuilds it from the documents if it ever drifts; see [FTS maintenance](maintenance.md).
