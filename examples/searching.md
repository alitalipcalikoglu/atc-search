# Searching

```bash
scurl "$SEARCH/v1/indexes/products/search?q=kırmızı%20elb&limit=10"
```

```json
{
  "total": 2, "nextCursor": null, "query": "\"kirmizi\" AND \"elb\"*",
  "items": [
    { "id": "p1", "title": "Kırmızı Yazlık Elbise", "body": "…", "tags": ["elbise", "yaz"], "attrs": { "color": "red", … }, "url": "https://shop.example/p/p1", "source": "shop-backend", "createdAt": "…", "updatedAt": "…", "score": 0.0000173 },
    …
  ],
  "facets": {}
}
```

`POST /v1/indexes/products/search` takes the same options as JSON (`q`, `filters`, `facets`, `limit`, `cursor`, `highlight`, `typo`, `sort`) and is the better choice for anything beyond a plain query string.

## Query syntax

| Input | Meaning |
|---|---|
| `kırmızı elbise` | both words (AND), the last one as a prefix: `elbise`, `elbiseler` |
| `"kot pantolon"` | the phrase, in that order |
| `elbise -askısı` | `elbise` but not `askısı` |
| `mavi kot "yüksek bel"` | words and phrases mix |
| `title:elbise -tags:aksesuar` | a word in one column; see [Field queries](field-queries.md) |

Everything else is treated as plain words: `OR`, `NEAR`, `*`, parentheses cannot break the query or reach FTS5 syntax. A `name:` prefix is a field query; only `title`, `body` and `tags` exist, any other name is `400 INVALID_QUERY`. Synonyms and stop-words of the index apply ([Synonyms and stop-words](synonyms-and-stopwords.md)); a misspelled word can be corrected ([Typo tolerance](typo-tolerance.md)). `query` in the response shows the expression that ran.

## Folding

Text is folded before indexing and before matching: case, diacritics and the Turkish dotted/dotless i. `kirmizi`, `KIRMIZI` and `Kırmızı` are the same word; `cilek` finds `Çilek`; `istanbul` finds `İstanbul`. Highlights still show the original spelling.

## Ranking

BM25 per field, weighted by the index's `weights`: a word in the title counts more than in the body, tags in between. Ties break by newest first. `score` is the raw (positive) BM25 value, comparable within one response only; use it to draw relevance bars, not to compare queries.

## Paging and sorting

`limit` up to `MAX_PAGE` (100). For the next page pass `nextCursor` back as `cursor`; it is `null` on the last page and once the next page would start past `MAX_OFFSET` (10 000) results, so refine the query instead of paging deeper. This offset cursor exists only because a ranked result has no stable key order. `sort=relevance` (default with a query), `newest`, `oldest`. An empty `q` browses the index with filters only, newest first.

To walk a whole index (an export, a consistency check against the owning database), use the keyset browse instead: no depth limit, and documents written meanwhile do not shift the pages.

```bash
page=$(scurl "$SEARCH/v1/indexes/products/documents?limit=100")
next=$(echo "$page" | jq -r .nextCursor)
while [ "$next" != "null" ]; do
  page=$(scurl "$SEARCH/v1/indexes/products/documents?limit=100&cursor=$next")
  next=$(echo "$page" | jq -r .nextCursor)
done
```

The cursor is opaque. A cursor from an earlier version is `400 INVALID_CURSOR`: start again from the first page.

Browse takes the same `q`, `facets` and `filter.<key>` parameters as search (one shared grammar), without ranking. With `q` the matching documents come by id, so a consistency check can walk exactly the documents a query finds:

```sh
scurl "$SEARCH/v1/indexes/products/documents?q=elbise&filter.brand=Mavi&filter.price=lt:1000&facets=color&limit=100"
```

```json
{ "items": [ { "id": "p1", "title": "Kırmızı Yazlık Elbise", "...": "…" } ], "total": 1, "query": "\"elbise\"*", "corrected": null,
  "facets": { "color": [ { "value": "red", "count": 1 } ] }, "nextCursor": null }
```

Pitfalls: send the same `q` and filters with every `cursor`; a cursor from a browse without `q` used with `q` (or the other way round) is `400 INVALID_CURSOR`. Changing only the filters between pages is not detected and gives a page of the new set starting after the old position. Unknown parameters (`sort`, `highlight`) are `400 VALIDATION_FAILED` on browse: it never ranks or highlights.

## Empty results

`total: 0` is a normal answer. Show "no results for …" plus a suggestion to remove filters; do not retry.
