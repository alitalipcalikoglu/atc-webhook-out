# atc-webhook-out

Outbound webhooks for your platform: partners subscribe to event types, your backends publish events, the service fans each event out to every matching subscriber with an HMAC-signed POST, retries on a schedule, disables endpoints that keep failing, and keeps the full delivery history. The counterpart of Stripe's or GitHub's webhooks inside your own product. HTTP only; the worker runs inside the same process.

Runtime dependencies: `fastify`, `@fastify/rate-limit`. Storage is SQLite via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set WEBHOOK_API_KEYS and SECRETS_KEY
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-webhook-out .
docker run -p 3009:3009 -v atc-webhook-out-data:/data --env-file .env atc-webhook-out
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **A subscription** is a receiver: `name`, `url`, event patterns (`order.paid`, `order.*`, `*`), custom `X-*` headers, a signing secret shown once at creation and stored encrypted (`SECRETS_KEY`, AES-256-GCM). Status `active`, `paused` (by an operator) or `disabled` (automatically, after `DISABLE_AFTER_FAILURES` consecutive dead deliveries). Paused and disabled subscribers receive no new events; their queued deliveries wait.
- **An event** is `{ type, data }` from a backend, optionally with an `Idempotency-Key` header (per publishing key). Publishing stores the event and queues one **delivery** per matching active subscription in the same transaction; `202` means queued for everyone.
- **A delivery** is one event to one subscriber through every attempt: `pending` → `running` → `succeeded` / `failed`, or `retrying` between attempts on `RETRY_SCHEDULE_SEC` (default 1 min, 5 min, 30 min, 2 h, 6 h, 24 h). `5xx`, `408`, `425`, `429`, timeouts and connection errors retry; other `4xx`, `3xx` and blocked targets fail at once. A receiver that answers with `Retry-After` (seconds or an HTTP date) is not called for that delivery before then, up to `MAX_BACKOFF_CAP_SEC`; the header never shortens the schedule. Interrupted attempts are retried after a restart.
- **Every call** carries `X-Webhook-Id` (event), `X-Webhook-Event`, `X-Webhook-Delivery`, `X-Webhook-Attempt`, `X-Webhook-Subscription`, `X-Webhook-Timestamp` and `X-Webhook-Signature` (`t=<unix>,v2=HMAC-SHA256(secret, "<t>.POST\n<path?query>\n<body>")`, bound to the receiver's path; two `v2` values during a secret rotation). Only `2xx` is success; redirects are not followed.
- **Per-subscription policy** (1.38): `retry: { maxAttempts, backoffBaseSec, backoffCapSec }` replaces the server schedule for that receiver (delay before retry n = `min(base × 2^(n-1), cap)` seconds, bounded by `MAX_RETRY_ATTEMPTS` and `MAX_BACKOFF_CAP_SEC`); `timeoutMs` per attempt (1000 … `MAX_DELIVERY_TIMEOUT_MS`); `filter`, a list of `{ path, op: eq|neq|in|exists, value }` rules on the event's `data` that must all match before a delivery is queued (publish, replay and bulk redeliver alike); `maxPerSecond`, a token bucket per worker process (`0` = unlimited); `auth`, a receiver credential sent as `Authorization` on top of the signature: `oauth2` client credentials (token cached per subscription, refreshed once when the receiver answers 401), `bearer` or `basic`. Credentials are sealed with `SECRETS_KEY` like signing secrets and shown only as `{ type, …, secret: "set" }`.
- **Operator tools**: test event, replay of a time window, redelivery of one delivery, cancel, secret rotation with a dual-signed grace period.
- **Outbound safety**: `https://` only unless `TARGET_ALLOW_HTTP`; host allowlist; private and loopback addresses blocked unless `TARGET_ALLOW_PRIVATE` (which requires the allowlist), link-local and cloud metadata addresses always; the resolved address is pinned; response capture bounded to 1 KiB.

## Ordering and per-subscription concurrency

`ordered: true` on a subscription (default `false`) makes its deliveries
**best-effort ordered**: the worker never claims a later delivery for that subscription while an
earlier one (by creation order — `deliveries.id`, a stable, collision-free autoincrement sequence,
not a timestamp) is still `pending`, `running` or `retrying`. This holds even while the earlier
delivery is sitting out its own retry backoff — a later, already-due delivery still waits for it.
**This is not a global or exactly-once ordering guarantee**: it's ordering per subscription, best
effort, enforced at claim time by the database itself (an atomic conditional query, not a
process-local lock), correct across any number of worker processes sharing the database. An ordered
subscription's effective in-flight cap is always 1, regardless of `SUBSCRIPTION_CONCURRENCY_MAX`.

`SUBSCRIPTION_CONCURRENCY_MAX` (default `4`) bounds how many of one **unordered** subscription's
deliveries may run at once, worker-wide — so one noisy or slow subscription with a huge backlog
can't consume the whole worker's `WORKER_CONCURRENCY` and starve every other subscription's
deliveries. This is a single global setting applied to every unordered subscription uniformly, not
a per-subscription override; enforced the same way as ordering (an atomic claim query, correct
across processes) — never a process-local `Set`/semaphore, which wouldn't hold across workers.

Both are proven under real cross-connection concurrency (separate `node:worker_threads`, separate
`DatabaseSync` connections to the same file, not simulated same-process interleaving) in
`test/ordering-and-cap.test.js`.

## Boundaries

**Purpose:** durable, retryable delivery of business events to external subscriber URLs.

**Responsibilities:** subscription management (secret rotation, pause/resume); event publish and fan-out; retry/backoff; replay; redeliver; test-delivery; delivery history.

**Non-responsibilities:** webhook-out ≠ scheduler — it delivers events it's told about, it does not schedule recurring or time-based work. Still no cross-subscription ordering guarantee (deliveries for different subscriptions interleave freely, by design). Per-subscription ordering (`ordered: true`) and a per-subscription in-flight cap now exist — see "Ordering and per-subscription concurrency" below.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database, cached 10 s) with worker state; service identity (version, API version, capabilities, schema version, service-core version). |
| POST | `/v1/subscriptions` | write | `{ name, url, events, description?, headers?, enabled?, ordered?, retry?, timeoutMs?, filter?, maxPerSecond?, auth? }` → `201 { subscription, secret }`. |
| GET | `/v1/subscriptions` | read | Sorted by name; `q`, `status`, `event`, `limit` ≤ 200, `cursor`. |
| GET / PATCH / DELETE | `/v1/subscriptions/:id` | read / write / write | Read; partial update incl. `enabled` and every policy field (`auth` is replaced whole or cleared with `null`; a `url` on another origin drops the stored credential and the custom headers unless the request sends `auth` and `headers` again, `200 { subscription, authDropped, headersDropped }`); delete with its deliveries. |
| POST | `/v1/subscriptions/:id/rotate` | write | New secret → `{ subscription, secret, previousValidUntil }`. |
| POST | `/v1/subscriptions/:id/test` | write | Queue a `webhook.test` event for this subscriber → `202 { event, delivery }`. |
| POST | `/v1/subscriptions/:id/replay` | write | `{ from, to?, limit?, cursor? }` → `202 { scanned, queued, nextCursor }`: re-queue matching events of the window, at most `limit` events (default 200, max 1000) per call; repeat with `cursor` until `nextCursor` is `null`. |
| POST | `/v1/subscriptions/:id/redeliver` | write | `{ since, until?, types?, limit? ≤ 1000, cursor? }` → `202 { scanned, queued, skipped, nextCursor }`: bulk redelivery paged by event seq; queues only events without a succeeded or active delivery to this subscription (idempotent per pair). |
| GET | `/v1/subscriptions/:id/deliveries` | read | That subscriber's deliveries (`status`, `limit`, `cursor`). |
| POST | `/v1/events` | publish | `{ type, data }` (+ `Idempotency-Key` header) → `202 { event, deliveries, duplicate }` (`200` on a repeat). |
| GET | `/v1/events`, `/v1/events/:id` | read | Newest first (`type`, `limit`, `cursor`); one event with its deliveries. |
| GET | `/v1/event-types` | read | Distinct types with counts and last seen. |
| GET | `/v1/deliveries`, `/v1/deliveries/:id` | read | All deliveries (`status`, `subscription`, `event`, `limit`, `before`); one with every attempt. |
| POST | `/v1/deliveries/:id/redeliver`, `…/cancel` | write | New delivery of the same event (`202`); cancel a queued or retrying one. |
| GET | `/v1/stats` | read | Subscriptions by status, events, deliveries by status (all time, 24 h), backlog, top failures, worker. |
| GET | `/metrics` | read | Prometheus text. |

Error codes: `VALIDATION_FAILED`, `INVALID_URL`, `INVALID_PATTERN`, `INVALID_HEADER`, `INVALID_EVENT_TYPE`, `INVALID_RANGE`, `INVALID_IDEMPOTENCY_KEY`, `INVALID_RETRY`, `INVALID_TIMEOUT`, `INVALID_FILTER`, `INVALID_RATE`, `INVALID_AUTH` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `SUBSCRIPTION_NOT_FOUND`, `EVENT_NOT_FOUND`, `DELIVERY_NOT_FOUND`, `NOT_FOUND` (404); `SUBSCRIPTION_EXISTS`, `DELIVERY_NOT_CANCELLABLE`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `EVENT_TOO_LARGE` (413); `RATE_LIMITED` (429). Full contract: [openapi.yaml](openapi.yaml).

### Publish from a backend

```bash
curl -s -X POST http://localhost:3009/v1/events \
  -H "Authorization: Bearer $PUBLISH_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: order-4821-paid" \
  -d '{ "type": "order.paid", "data": { "orderId": 4821, "total": 349.9 } }'
```

## Conventions

- Ids use the platform's one format: subscriptions `sub_…`, events `evt_…`, deliveries `dlv_…` (`<prefix>_<time><random>`; the delivery id is also the `x-webhook-delivery` header).
- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Cursors are opaque (bulk redeliver's too); one the route did not issue is `400 INVALID_CURSOR`.
- `POST /v1/events` deduplicates by the `Idempotency-Key` header for as long as the event is kept; a known key with another `type` or other `data` is `409 IDEMPOTENCY_MISMATCH`. Test, replay, redeliver (single and bulk) and cancel honour `Idempotency-Key` with the platform's 24 h replay (per API key and caller). Subscription create and rotate answer with the signing secret and never replay.

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md), including [receiving and verifying a webhook](examples/receiving.md).

## Configuration

All settings come from environment variables and are validated at startup. See [.env.example](.env.example). Required: `WEBHOOK_API_KEYS`, `SECRETS_KEY`.

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

Per-subscription policy bounds: `MAX_DELIVERY_TIMEOUT_MS` (default = `DELIVERY_TIMEOUT_MS`, never below it, at most 120 000) caps a subscription's `timeoutMs`; `MAX_RETRY_ATTEMPTS` (default 20, 1 … 50) caps `retry.maxAttempts`; `MAX_BACKOFF_CAP_SEC` (default 86 400, at most 604 800) caps `retry.backoffCapSec` and the wait a receiver may ask for with `Retry-After`. A subscription without its own `retry` follows `RETRY_SCHEDULE_SEC`; without `timeoutMs`, `DELIVERY_TIMEOUT_MS`.

Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`, at most `60000`; `30s` and the other duration forms are accepted) is how long the audit backlog may keep being delivered after the worker has drained. The force-exit budget is `MAX_DELIVERY_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 10 000 (30 000 ms by default, since `MAX_DELIVERY_TIMEOUT_MS` defaults to `DELIVERY_TIMEOUT_MS`); an OAuth token request runs inside the attempt's own budget, never on top of it. PM2's `kill_timeout` in `ecosystem.config.cjs` is 210 000 ms, the largest value the validated ranges allow plus headroom. See [docs/READINESS.md](docs/READINESS.md).

## Breaking changes

- **1.38: `maxPerSecond` is per worker process.** A subscription's rate limit is a token bucket in each worker process; with N worker processes the receiver sees up to N × the limit. `/v1/stats` counters gain `throttled` and `/metrics` gains `webhook_out_throttled_total`.
- **1.34: signatures bind method and path.** `X-Webhook-Signature` tags are now `v2 = HMAC-SHA256(secret, "<t>.POST\n<path?query>\n<body>")` instead of `v1` over the body alone, so a signature captured on one receiver path cannot be replayed against another within the 300 s window. Receivers must include `POST` and the request path with its query string when verifying, see [examples/receiving.md](examples/receiving.md); a receiver still checking `v1` rejects every delivery until it is updated. Subscription secrets and the rotation grace are unchanged (two `v2` values during a rotation).

## Security notes

- **At-least-once delivery, not exactly-once.** If the receiver returns `2xx` but this process dies before the delivery's local `succeeded` state commits, the same delivery is retried and the receiver gets the same request again — do not assume the receiver sees each delivery only once. `X-Webhook-Delivery` is the delivery row's own id and stays identical across every retry attempt of that delivery (only `X-Webhook-Attempt` changes); a receiver can use it as an idempotency/deduplication key. A replay (`POST /v1/subscriptions/:id/replay`) or a redeliver (`POST /v1/deliveries/:id/redeliver`) is a deliberate resend, not a retry: it creates a brand-new delivery with its own new `X-Webhook-Delivery`, carrying the same `X-Webhook-Id` (event id) as the original — a receiver that also wants to ignore intentional replays needs to dedupe on `X-Webhook-Id` instead, separately from retry-deduping on `X-Webhook-Delivery`.
- API keys compared in constant time; per-key rate limit; roles are the platform scheme `read` | `write` | `readwrite` | `admin` plus `publish` (keys that can only inject events; write-capable keys publish too), checked before body validation, so a key without the role gets `403 FORBIDDEN` first.
- Subscriber secrets are generated here (`whsec_` + 256 random bits), returned once, sealed with AES-256-GCM under `SECRETS_KEY` and never logged or listed. Rotation keeps the old secret signing for a bounded grace.
- Subscription headers may not set `Authorization`; provenance is the signature. A receiver that needs a credential gets it through `auth` (oauth2 client credentials, bearer or basic), which is validated, sealed with `SECRETS_KEY`, written only (responses show `secret: "set"`), reduced to its `type` in audit meta, and never logged. The credential is bound to the receiver's origin: a `PATCH` that moves `url` to another scheme, host or port without sending `auth` drops it (`authDropped: true` in the response and in the audit meta; send `auth` again), and likewise removes the custom headers unless it sends `headers` (`headersDropped` lists their names), so a key that can edit subscriptions cannot redirect a stored credential to a host of its own. `auth` is always replaced whole with its secret, so an OAuth `tokenUrl` cannot change while the old `clientSecret` stays. An OAuth `tokenUrl` passes the same outbound guard as a delivery URL. Mutual TLS (client certificates) is out of scope; terminate it at a proxy in front of the receiver. `X-Webhook-*` names are reserved.
- SSRF guard on every delivery: scheme, host allowlist, credentials in URL, private/special address ranges (IPv4 and IPv6 including mapped and NAT64 forms), pinned address, no redirects, bounded response capture.
- Event data is bounded (`MAX_EVENT_BYTES`), bodies capped (`BODY_LIMIT`), unknown fields rejected.
- `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on every response; container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config` | `src/config.js` | Validated environment, key roles, retry schedule |
| `Database` | `src/db.js` | SQLite connection, migrations, transactions |
| `SubscriptionStore`, `EventStore`, `DeliveryStore` | `src/store/` | Subscribers, events, the delivery queue and history |
| `SubscriptionService` | `src/domain/subscription-service.js` | Validation, sealed secrets, rotation, pause/resume |
| `EventService` | `src/domain/event-service.js` | Publish and fan-out, idempotency, test, replay, redeliver, cancel |
| `EventMatch`, `FilterMatch`, `WebhookError` | `src/domain/` | Type and pattern rules, payload filter rules, errors |
| `SecretBox` | `src/crypto/secret-box.js` | AES-256-GCM sealing of secrets at rest |
| `NetGuard`, `HttpCaller`, `AuthProvider` | `src/net/` | SSRF guard, the outbound call and its HMAC signature (core `Signer`), receiver credentials (OAuth token cache) |
| `Worker` | `src/worker.js` | Delivery loop, concurrency, retry schedule or per-subscription policy, per-subscription token buckets (`maxPerSecond`), credential header and one OAuth refresh on 401, auto-disable (never overriding an operator's concurrent pause), recovery, retention; an outcome that cannot be recorded is logged and reclaimed by lease expiry, never a process crash |
| `WebhookApi`, `ApiKeyAuth`, `Schemas`, `Views` | `src/http/` | Fastify routes, roles, shapes |

## Out of scope by design

- Per-subscriber transformation of payloads: receivers get the event as published (a `filter` decides whether an event is sent, never what it contains).
- Mutual TLS towards receivers: the delivery carries a signature and, when configured, an `Authorization` credential; client certificates are not supported.
- Ordered delivery guarantees: put a sequence in `data`.
- Subscriber self-service (partners creating their own subscriptions): front this API with your own portal and a `write` key.
- Encryption of event payloads at rest: sign, do not encrypt; keep secrets out of `data`.
- True multi-host distribution: every process (API or worker, however many) must reach the same `DB_PATH` file on one host — there is no network-shared counter store. Splitting across hosts still means splitting subscribers across separate `atc-webhook-out` instances, each with its own database.

## Operational events

When a subscription is disabled after `DISABLE_AFTER_FAILURES` dead deliveries, the service publishes `ops.webhook.subscription_disabled` (`{ subscription, id, failures, url }`, source `atc-webhook-out`) through its own channel, so an `ops.*` subscriber (the stack's alert hub in atc-status) can tell an operator. `SUBSCRIPTION_SEEDS` (`name|url|event+event|secret`) creates such a subscription at start with a secret the receiver already knows; existing subscriptions are never changed. Platform event types are listed in the stack's `docs/EVENTS.md`.

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## API/worker runtime split

`src/index.js` (default) runs both the HTTP API and the worker loop in one process — nothing about
existing single-process deployments changes. Two more entry points exist for a split deployment:
`src/api-main.js` (HTTP only, never claims a delivery) and `src/worker-main.js` (worker only, no
HTTP listener at all — PM2's own process state is the liveness signal). All three share the same
`Config`, the same database, the same migrations. `npm run api` / `npm run worker` run them
directly; `ecosystem.config.cjs` has the split apps ready to uncomment. An API-only process's
`/ready` and `/v1/stats` report worker liveness and in-flight count from the database
(`worker_heartbeat`, `deliveries.status = 'running'`) instead of an in-process `Worker` object.

## Lease ownership and scaling model

**Scaling class B — single-node stateful**, where "single-node" means one host, not one process: every
process (however many) shares one SQLite file at `DB_PATH`; there is no shared state across hosts. See
[docs/READINESS.md](docs/READINESS.md)'s "Scaling model" for the full class table.

Every claimed delivery gets a fencing token (`owner_token`) and a lease (`lease_until`), not just a
status column. A worker renews the lease every `HEARTBEAT_MS` while a call is in flight
(`LEASE_MS`, default 30s; `HEARTBEAT_MS`, default 10s — must be well under `LEASE_MS`), so a call
taking longer than `LEASE_MS` never loses its lease on its own. If a worker crashes or hangs long
enough that its lease genuinely expires, another worker (or the same one, restarted) reclaims the
delivery as a failed attempt — following the normal retry schedule — and the fencing token means
the original worker cannot overwrite that outcome if it later finishes the call it no longer owns.

This makes **multiple worker processes against the same `DB_PATH` a supported topology**: the
commented-out split `atc-webhook-out-worker` app in `ecosystem.config.cjs` can run with `instances` >
1. Claiming is atomic across processes (`BEGIN IMMEDIATE` around the whole read-decide-write),
proven with real cross-connection concurrency in `test/lease-concurrency.test.js`. Per-subscription
ordering and the concurrency cap are enforced by that same atomic claim, so they hold across however
many worker processes are running too — proven in `test/ordering-and-cap.test.js`. Still one host,
one SQLite file — not a distributed counter store. See [docs/READINESS.md](docs/READINESS.md) for
the full contract.

## Observability

Every request gets a `reqId`, either generated or taken over from an inbound
`X-Request-Id` of up to 128 characters (matching every other internal-only service on
this platform), plus `traceId`/`spanId` from an inbound `traceparent`, trusted only from one
of the `TRUSTED_PROXIES` (see [OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md)). Neither of this
service's own outbound calls (subscriber deliveries — external, operator-configured; audit batches
— deliberately unwired) forwards a request id or trace context onward. `GET /metrics` mixes
database-backed counts (subscriptions, events, deliveries by status) with in-memory counters that
reset on restart (delivery outcomes since start, retries, disables). See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The state that matters is the SQLite file at `DB_PATH` plus, out of band, `SECRETS_KEY` (without
it, stored subscriber secrets are unreadable) and `WEBHOOK_API_KEYS` — neither lives in the
database. Use `stack backup`/`stack restore` from the workspace root (see `atc-stack/docs/UPGRADE.md`)
to snapshot and restore the database consistently alongside the rest of the stack — it uses
`VACUUM INTO` against the live file, so a consistent copy does not require stopping the process or
risk missing data still in the WAL file. `SECRETS_KEY` and `WEBHOOK_API_KEYS` are not part of that
backup and must be captured separately. On every start, before applying a pending migration to an
existing database, the service itself also snapshots the file to `DB_PATH.pre-v<N>-<timestamp>`
(directory overridable with `DB_BACKUP_DIR`) — a manual last resort if `stack restore` is
unavailable. Restoring means putting the file back at `DB_PATH` with the *same* `SECRETS_KEY` that
sealed it, then verifying with `/ready` and a read call.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade), with the matching
`SECRETS_KEY`, and run the previous version of this service against it. See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

## License

MIT, see [LICENSE](LICENSE).
