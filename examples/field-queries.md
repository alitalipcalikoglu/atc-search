# Field queries

Restrict a word or a phrase to one column with `field:`. The fields are the three searched columns: `title`, `body`, `tags`.

```bash
scurl "$SEARCH/v1/indexes/products/search?q=title:elbise%20body:%22pamuklu%20hafif%22%20-tags:aksesuar"
```

```json
{ "query": "title : \"elbise\" AND body : \"pamuklu hafif\" NOT tags : \"aksesuar\"", "total": 1, "…": "…" }
```

| Input | Meaning |
|---|---|
| `title:elbise` | `elbise` in the title (as the last word, also as a prefix: `title:elb`) |
| `body:"yüksek bel"` | the phrase in the body |
| `-tags:aksesuar` | not tagged `aksesuar` |
| `mavi title:kot` | `mavi` anywhere and `kot` in the title |

## Errors

- Any other field name is `400 INVALID_QUERY` (`unknown field "price"; fields are title, body, tags`). Attributes are filtered with `filter.<key>`, not in `q`: see [Filters and facets](filters-and-facets.md) and [Numeric range filters](numeric-filters.md).
- Text that looks like `name:value` is read as a field query, so `https://example.com` is refused. Quote it to search for it: `"https://example.com"`.
- A query made of exclusions only (`-tags:x`, `-foo`) is `400 INVALID_QUERY`: there is nothing to exclude from.
- Field names are case-insensitive (`Title:elbise` works). Something that starts with a digit (`10:30`) is not a field query; it is searched as the phrase `"10 30"`.

Synonyms and typo correction apply inside a field query too: `title:jean` with the group `["jean", "kot"]` matches either word in the title.
