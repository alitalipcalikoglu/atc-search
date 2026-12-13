# Numeric range filters

Number attributes (`"price": 499`, `"sizes": [36, 38]`) can be filtered by range, next to the exact-match filters.

| Value | Means |
|---|---|
| `gte:10` | >= 10 |
| `gt:10` | > 10 |
| `lte:500` | <= 500 |
| `lt:500` | < 500 |
| `between:100,500` | 100 <= value <= 500 |

```bash
scurl "$SEARCH/v1/indexes/products/search?q=elbise&filter.price=between:100,500&filter.brand=Mavi"
scurl "$SEARCH/v1/indexes/products/search?filter.price=gte:100&filter.price=lt:1000"
scurl -X POST $SEARCH/v1/indexes/products/search -d '{ "filters": { "price": ["gte:100", "lt:1000"], "inStock": ["true"] } }'
```

- Several ranges on one key are intersected (`gte:100` and `lt:1000` = 100 <= price < 1000) and ANDed with the key's exact values, if any. Keys are ANDed as always.
- An array attribute matches when one of its numbers is inside the range: `sizes: [36, 38]` matches `between:37,40`.
- Only values sent as JSON numbers are numbers. `"price": "499"` (a string) is not range-filtered; it still matches `filter.price=499` exactly.
- Facets count the range-filtered set.
- `between:100,500` is never split on its comma in the GET form.

## Errors

`400 INVALID_QUERY` for a value that starts like a range but is not one: `gte:cheap`, `between:500,100` (lower bound first), `between:1`, `lt:Infinity`, hex like `gt:0x10`. A string attribute value that itself begins with `gte:` and so on cannot be filtered by equality.

## Existing data

Number values indexed before this version were copied into the range table when the service upgraded its database (schema v3); nothing needs to be reindexed.
