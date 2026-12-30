# Mirror of atc-content

Search can keep one index per atc-content namespace in step with what is published, so translators and support staff can search the live strings ("which key says 'Sepetiniz'?").

## Setup

On search: `CONTENT_URL` and `CONTENT_API_KEY` (a `read` key on atc-content), optionally `CONTENT_INDEX_PREFIX` (default `content-`) and `CONTENT_INDEX_LANGUAGE` (default `tr`). For automatic updates also `SYNC_HOOK_SECRET`, and a subscription on atc-webhook-out:

```
SUBSCRIPTION_SEEDS=search-content|http://127.0.0.1:3010/v1/hooks/webhook-out|content.release.*|<SYNC_HOOK_SECRET>
```

atc-content must publish its events (`WEBHOOK_OUT_URL` + key). The stack sets all of this up.

## What happens

Publishing (or rolling back) namespace `shop` sends `content.release.published` → atc-webhook-out signs and delivers it → search fetches that release and makes `content-shop` hold exactly its strings:

| Field | Value |
|---|---|
| id | `<locale>:<key>`, e.g. `tr:cart.title` |
| title | the text in that locale |
| body | the key's description |
| attrs | `namespace`, `locale`, `key` |
| tags / facet | `locale` |

Empty values are skipped. Keys removed from the release disappear from the index. If the sync fails (content unreachable, a body over 64 MiB, an unexpected shape, a release number that is not a positive integer, a key whose `<locale>:<key>` id would pass 200 characters), the hook answers `502 UPSTREAM_FAILED` and atc-webhook-out retries with its normal backoff. Syncs of one namespace run one after another, and a delivery for a release older than the one already mirrored is skipped (`skipped: true`, `mirrored: <n>`), so two deliveries racing each other (published r8, rolled back to r9) always leave the newest in place. The mirrored release is stored on the index itself (editing the description does not change it).

A namespace that was deleted and created again starts over at release 1. When a delivery is older than the mirrored release, search asks atc-content for the newest one: if that is lower too, the namespace is a new one (release numbers only grow within a namespace) and its newest release replaces the old strings.

A text whose document (text, description, attributes) is over `MAX_DOC_BYTES` (64 KiB) is left out and the rest is indexed. This needs a raised `MAX_VALUE_LENGTH` in atc-content; raise `MAX_DOC_BYTES` with it. The answer names what is missing:

```json
{ "index": "content-shop", "release": 8, "removed": 412, "indexed": 411, "oversizedCount": 1, "oversized": ["tr:legal.terms"] }
```

## Sync state and lag

`GET /v1/indexes/content-shop` and every item of `GET /v1/stats` carry the mirror state:

```json
"sync": { "release": 7, "syncedAt": "2026-10-14T09:00:03.120Z", "lagSeconds": 3 }
```

`lagSeconds` is the time from the release's publication in atc-content (its `createdAt`) to its mirroring here; `null` when atc-content sent no publication time. `sync` is `null` on indexes the mirror does not write. `/metrics` exports the same number as `search_sync_lag_seconds{index="content-shop"}`: alert when it climbs (deliveries stuck or retried) rather than on a single slow sync.

## On demand

The first fill, or after changing the prefix:

```bash
curl -s -X POST $SEARCH/v1/sync/content/shop -H "Authorization: Bearer $KEY"
```

```json
{ "index": "content-shop", "release": 7, "removed": 0, "indexed": 412 }
```

Then search it like any index:

```bash
curl -s "$SEARCH/v1/indexes/content-shop/search?q=sepet&filter.locale=tr&highlight=true" -H "Authorization: Bearer $KEY"
```

## Pitfalls

- The mirror owns its index: documents put there by hand are removed at the next sync.
- Drafts are not mirrored, only published releases.
- `/metrics` has `search_content_sync_total{outcome}` (`ok`, `failed`, `ignored`) and `search_content_sync_oversized_total`: when it rises, a text is missing from the index.
- The lag measures publication to mirroring of the releases that did arrive. A release that never reaches search does not move it: watch `search_content_sync_total{outcome="failed"}` and atc-webhook-out's delivery failures for that.
