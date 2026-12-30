# Per-subscription delivery policies

Since 1.38 a subscription can override the server-wide delivery behaviour for its own receiver: how
often and how long to retry, how long one attempt may take, and how many deliveries per second it
accepts. Each field is optional, validated against bounds the operator sets in the environment, and
can be changed later with `PATCH`.

## Own retry policy

```bash
wcurl -X POST $WH/v1/subscriptions -d '{
  "name": "erp-sync",
  "url": "https://erp.example/hooks/orders",
  "events": ["order.*"],
  "retry": { "maxAttempts": 5, "backoffBaseSec": 30, "backoffCapSec": 600 }
}'
```

Attempt `n` (1-based) that fails retryably is retried after `min(backoffBaseSec × 2^(n-1), backoffCapSec)`
seconds (later if the receiver sent a longer `Retry-After`, see [retries](retries.md)): 30 s, 60 s, 120 s, 240 s, then after the fifth attempt the delivery is `failed`. `maxAttempts`
is required inside `retry`; `backoffBaseSec` defaults to 60 and `backoffCapSec` to 3600. The delivery
row shows the resulting `maxAttempts`, so `GET /v1/deliveries/:id` tells you which policy applied.

Bounds (`400 INVALID_RETRY` when exceeded): `maxAttempts` 1 … `MAX_RETRY_ATTEMPTS` (default 20),
`backoffCapSec` 1 … `MAX_BACKOFF_CAP_SEC` (default 86 400), `backoffBaseSec` 1 … `backoffCapSec`.

`"retry": null` on `PATCH` returns the subscription to the server schedule (`RETRY_SCHEDULE_SEC`).
Deliveries already queued keep the `maxAttempts` they were created with; the delay before their next
retry follows the subscription's policy at the time of the failure.

## Own timeout

```bash
wcurl -X PATCH $WH/v1/subscriptions/sub_9f2c… -d '{ "timeoutMs": 45000 }'
```

Each attempt to this receiver may take 45 s instead of `DELIVERY_TIMEOUT_MS`. The ceiling is
`MAX_DELIVERY_TIMEOUT_MS` (defaults to `DELIVERY_TIMEOUT_MS`; `400 INVALID_TIMEOUT` above it), so
raising a receiver's timeout is an operator decision: set `MAX_DELIVERY_TIMEOUT_MS=60000` in the
environment first. The shutdown budget (`forceExitMs`) is sized from that maximum, see the README's
Configuration section. `"timeoutMs": null` restores the default.

## Rate limit

```bash
wcurl -X PATCH $WH/v1/subscriptions/sub_9f2c… -d '{ "maxPerSecond": 20 }'
```

The worker keeps a token bucket per rate-limited subscription: capacity and refill rate are both
`maxPerSecond`, every started delivery takes one token. Due deliveries beyond the bucket stay queued
and are picked up on the next pass; nothing fails and nothing is reordered. `0` (the default) means
unlimited; the maximum is 10 000.

What to expect: the bucket lives in each worker process, so with two worker processes the receiver
sees up to 2 × `maxPerSecond`. `GET /v1/stats` counts held-back rows in `worker.sinceStart.throttled`
(a delivery counts once per pass it waits) and `/metrics` exposes `webhook_out_throttled_total`; a
value that keeps rising while the backlog grows means the limit is lower than the publish rate.

## Reading the policy back

```json
{
  "subscription": {
    "id": "sub_9f2c…", "name": "erp-sync",
    "retry": { "maxAttempts": 5, "backoffBaseSec": 30, "backoffCapSec": 600 },
    "timeoutMs": 45000,
    "filter": [],
    "maxPerSecond": 20,
    "auth": null
  }
}
```

`filter` and `auth` are covered in [Payload filters](filters.md) and [Receiver authentication](receiver-auth.md).

## Pitfalls

- A very small `backoffBaseSec` with a large `maxAttempts` hammers a receiver that is down; pair
  short delays with a low attempt count, or rely on `DISABLE_AFTER_FAILURES`.
- `retry.maxAttempts: 1` means no retry at all: a timeout fails the delivery at once.
- `maxPerSecond` throttles starts, not completions: with a slow receiver `SUBSCRIPTION_CONCURRENCY_MAX`
  is usually the binding limit.
