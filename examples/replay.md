# Replaying events

Scenario: the partner's endpoint was misconfigured for two hours; deliveries died; or a new subscriber wants everything since midnight.

```bash
wcurl -X POST $WH/v1/subscriptions/sub_9f2c…/replay -d '{ "from": "2026-09-17T08:00:00Z", "to": "2026-09-17T10:00:00Z" }'
```

```json
{ "scanned": 200, "queued": 137, "nextCursor": "eyJzZXEiOjQ4MjEzLCJ0byI6MTc4OTYzODQwMDAwMH0" }
```

`202`: every stored event in the window (`to` exclusive, default now) that matches the subscription's patterns and filter gets a **new** delivery. Existing deliveries are untouched, so a receiver that already processed some of them must de-duplicate on `X-Webhook-Id` ([receiving](receiving.md)).

## Large windows

One call scans at most `limit` events (default 200, max 1000) and says where it stopped. Repeat the same request with `cursor` until `nextCursor` is `null`:

```bash
wcurl -X POST $WH/v1/subscriptions/sub_9f2c…/replay -d '{ "from": "2026-09-17T08:00:00Z", "to": "2026-09-17T10:00:00Z", "limit": 1000, "cursor": "eyJzZXEiOjQ4MjEzLCJ0byI6MTc4OTYzODQwMDAwMH0" }'
```

The cursor keeps the end of the window: leave `to` out of every call and the walk still ends at the time of the first one, so events published meanwhile are not sent twice. Pass it back unchanged; anything else is `400 INVALID_CURSOR`.

## Details

- Works on paused and disabled subscriptions too; the deliveries wait until the subscription is resumed.
- Test events (`webhook.test`) are never replayed.
- The window is walked by event sequence, so any number of events sharing one millisecond at a page boundary are replayed exactly once.
- The window is bounded by `EVENT_RETENTION_DAYS`; older events are gone.

Use `GET /v1/subscriptions/:id/deliveries?status=failed` first to see what died, and `GET /v1/events?type=order.paid` to eyeball the window.
