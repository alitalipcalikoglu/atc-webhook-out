# Payload filters

A subscription's `events` patterns select by type. Since 1.38 `filter` selects by content: a list of
rules on the event's `data` that must all match before a delivery is queued. A filtered-out event
leaves no delivery for that subscription, exactly like an event of another type.

## Only gold customers, only orders with a total

```bash
wcurl -X POST $WH/v1/subscriptions -d '{
  "name": "vip-desk",
  "url": "https://vip.example/hooks",
  "events": ["order.*"],
  "filter": [
    { "path": "customer.tier", "op": "in", "value": ["gold", "platinum"] },
    { "path": "order.total", "op": "exists" }
  ]
}'
```

```bash
wcurl -X POST $WH/v1/events -d '{ "type": "order.paid", "data": { "customer": { "tier": "gold" }, "order": { "total": 1200 } } }'
# → 202 { "deliveries": 1, … }  (vip-desk gets it)
wcurl -X POST $WH/v1/events -d '{ "type": "order.paid", "data": { "customer": { "tier": "bronze" }, "order": { "total": 10 } } }'
# → 202 { "deliveries": 0, … }  (no subscription wanted it; the event is still stored)
```

## Rules

| `op` | matches when |
|---|---|
| `eq` | the field equals `value` (string, number, boolean or null; strict, `"1"` ≠ `1`) |
| `neq` | the field is missing, not a scalar, or differs from `value` |
| `in` | the field equals one of the 1–50 scalars in `value` |
| `exists` | the field is present (`value` true, the default) or absent (`value` false); `null` counts as present |

`path` is a dot path into `data`: letters, digits, `_` and `-`, up to 200 characters, at most 20 rules.
Arrays are opaque: `items.0.sku` never matches, and an array field is neither `eq` to anything nor a
scalar for `in`. An object compared with `eq` never matches.

Normalised rules are returned on the subscription (`exists` gets its default `value: true`).

## Where filters apply

- `POST /v1/events`: fan-out evaluates type patterns, then the filter, before a delivery row exists.
- `POST /v1/subscriptions/:id/replay` and `POST /v1/subscriptions/:id/redeliver`: the same check, so
  a window replay after tightening a filter re-sends only what the current filter allows.
- `POST /v1/subscriptions/:id/test`: the `webhook.test` event bypasses the filter, it is meant to
  check reachability and the signature.

Changing the filter affects future events only; deliveries already queued are not re-evaluated.

## Pitfalls

- Filters see the published `data`, nothing else: event `type`, `source` and `createdAt` are not
  addressable (use `events` patterns for the type).
- `neq` is permissive by design: a missing field passes. Combine with `exists` when the field must be
  there.
- `400 INVALID_FILTER` names the offending rule index (`filter[2].value …`).
