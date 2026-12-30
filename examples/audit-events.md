# Audit events

Set both variables to forward events to the audit service (repository `atc-audit`); leave both empty to keep the service silent:

```
AUDIT_URL=http://10.0.0.5:3005
AUDIT_API_KEY=<the webhook-out key from AUDIT_API_KEYS, role write>
```

The key id becomes the event `source` on the audit side. Events are buffered in memory (up to 5 000), flushed every 2 seconds in batches of 200, retried with backoff and idempotent ids, and kept while the audit service refuses the key or cannot be reached; only events it finds invalid are dropped, with a log line. A request is never slowed down or failed by auditing.

## Actions

One event per completed write request, `outcome: "success"` for 2xx, `outcome: "denied"` when the key's role refused it (403). Failed validations and other errors are not audit events.

| Action | Request |
|---|---|
| `atc-webhook-out.subscription.create` | `POST /v1/subscriptions` |
| `atc-webhook-out.subscription.update` | `PATCH /v1/subscriptions/:id` |
| `atc-webhook-out.subscription.delete` | `DELETE /v1/subscriptions/:id` |
| `atc-webhook-out.subscription.rotate` | `POST /v1/subscriptions/:id/rotate` |
| `atc-webhook-out.subscription.test` | `POST /v1/subscriptions/:id/test` |
| `atc-webhook-out.subscription.replay` | `POST /v1/subscriptions/:id/replay` |
| `atc-webhook-out.subscription.redeliver` | `POST /v1/subscriptions/:id/redeliver` (meta: the window and `queued`/`skipped`) |
| `atc-webhook-out.delivery.redeliver` | `POST /v1/deliveries/:id/redeliver` |
| `atc-webhook-out.delivery.cancel` | `POST /v1/deliveries/:id/cancel` |

## Event shape

```json
{
  "id": "0f1a…",
  "at": "2026-09-17T10:00:00.000Z",
  "action": "atc-webhook-out.subscription.create",
  "outcome": "success",
  "actor": { "type": "apikey", "id": "atc-console" },
  "target": { "type": "…", "id": "…" },
  "ip": "203.0.113.7",
  "userAgent": "…",
  "requestId": "…",
  "meta": { "…": "…" }
}
```

`meta` carries the request patch or a summary (counts) where useful; secrets never appear in it. For `atc-webhook-out.subscription.update` custom `headers` are reduced to their names (header values can hold credentials and are not forwarded) and a receiver `auth` to its `type` alone; `authDropped: true` marks a patch that moved `url` to another origin and cleared the stored credential, `headersDropped: [names]` one that removed the custom headers for the same reason; `create` records only the target id. Query the audit service by `source=atc-webhook-out`, `actionPrefix=atc-webhook-out.` or by target to reconstruct what happened to an entity.
