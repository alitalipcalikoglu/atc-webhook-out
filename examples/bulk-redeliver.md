# Bulk redelivery

`POST /v1/subscriptions/:id/redeliver` (1.38) re-sends a time window to one subscription without
duplicating what already arrived. It complements the two older tools: [replay](replay.md) always
creates a new delivery for every matching event, and `POST /v1/deliveries/:id/redeliver` re-sends one
delivery.

## After an outage at the receiver

The receiver was down from 09:00 to 09:40; its deliveries exhausted their retries and are `failed`,
and the subscription was paused in between, so some events were never queued at all.

```bash
wcurl -X POST $WH/v1/subscriptions/sub_9f2c…/redeliver -d '{
  "since": "2026-09-17T09:00:00Z",
  "until": "2026-09-17T10:00:00Z",
  "limit": 500
}'
```

```json
{ "scanned": 500, "queued": 212, "skipped": 288, "nextCursor": "eyJzZXEiOjQ4MjEzfQ" }
```

- `scanned`: events in this page of the window, wanted or not.
- `queued`: new deliveries created, one per wanted event that had no `succeeded`, `pending`,
  `running` or `retrying` delivery to this subscription.
- `skipped`: wanted events that already have such a delivery.
- `nextCursor`: an opaque string to continue from; `null` when the window is exhausted. Pass it back unchanged: anything else is `400 INVALID_CURSOR`.

Page until `nextCursor` is `null`:

```bash
wcurl -X POST $WH/v1/subscriptions/sub_9f2c…/redeliver -d '{
  "since": "2026-09-17T09:00:00Z", "until": "2026-09-17T10:00:00Z", "limit": 500, "cursor": "eyJzZXEiOjQ4MjEzfQ"
}'
```

`limit` defaults to 200 and may not exceed 1000; `until` defaults to now; `types` restricts the
window to exact event types (`["order.paid", "order.refunded"]`).

## Idempotent per (subscription, event)

Running the same window twice queues nothing the second time: the first run's deliveries are now
`pending` or `succeeded`. Only `failed` and `cancelled` deliveries, and events the subscription never
received (paused, disabled, created before the subscription, or filtered out at the time), are
re-sent. The subscription's `events` patterns and `filter` are evaluated with their current values.

The receiver sees a fresh `X-Webhook-Delivery` with the original `X-Webhook-Id`; dedupe on the event
id if intentional resends must be ignored.

## Pitfalls

- A paused or disabled subscription accepts the request and queues deliveries, which wait until it is
  active again; resume it first if you expect immediate progress.
- Windows are by event `createdAt`, half-open (`since` inclusive, `until` exclusive); `until` must be
  after `since` (`400 INVALID_RANGE`).
- Test events (`webhook.test`) are never part of a window.
- The write is audited as `atc-webhook-out.subscription.redeliver` with the window and the counts.
