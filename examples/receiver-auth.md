# Receiver authentication

Every delivery is signed (`X-Webhook-Signature`, see [Receiving a webhook](receiving.md)). Some
receivers additionally sit behind a gateway that wants an `Authorization` header: an OAuth 2.0
client-credentials token, a static bearer token or HTTP basic credentials. Since 1.38 a subscription
carries that credential in `auth`.

## OAuth 2.0 client credentials

```bash
wcurl -X POST $WH/v1/subscriptions -d '{
  "name": "partner-gateway",
  "url": "https://api.partner.example/webhooks/orders",
  "events": ["order.paid"],
  "auth": {
    "type": "oauth2",
    "tokenUrl": "https://auth.partner.example/oauth/token",
    "clientId": "atc-webhooks",
    "clientSecret": "s3cr3t",
    "scope": "webhooks:write"
  }
}'
```

Before the first delivery the worker POSTs `grant_type=client_credentials&scope=webhooks:write` to
`tokenUrl` with the client id and secret in an HTTP Basic header (RFC 6749 section 4.4 / 2.3.1) and
expects `{ "access_token": "…", "expires_in": 3600 }`. The token is cached per subscription until
30 s before `expires_in` (300 s when the server omits it) and sent as `Authorization: Bearer …`.

When the receiver answers `401`, the worker drops the cached token, fetches a new one and repeats the
same attempt once; only a second `401` becomes the attempt's outcome (a permanent failure, `4xx`).
Changing the credential with `PATCH` also drops the cached token.

The token request obeys the same outbound rules as deliveries (`TARGET_ALLOW_HTTP`,
`TARGET_ALLOWED_HOSTS`, no private addresses; `400 INVALID_AUTH` otherwise) and runs inside the
attempt's time budget: at most `min(10 s, timeoutMs / 2)`, the receiver gets what is left.
The token budget includes the token host's address lookup: a DNS resolver that does not answer in
time fails the attempt as a retryable token error (`oauth2 token request failed: … resolving the
address`) without sending the client secret; a token URL refused by the outbound rules is permanent.

## Bearer and basic

```bash
wcurl -X PATCH $WH/v1/subscriptions/sub_9f2c… -d '{ "auth": { "type": "bearer", "token": "eyJhbGci…" } }'
wcurl -X PATCH $WH/v1/subscriptions/sub_9f2c… -d '{ "auth": { "type": "basic", "username": "hooks", "password": "p@ss" } }'
```

Sent verbatim as `Authorization: Bearer …` / `Authorization: Basic base64(username:password)`.

## What the API shows

```json
"auth": { "type": "oauth2", "tokenUrl": "https://auth.partner.example/oauth/token", "clientId": "atc-webhooks", "scope": "webhooks:write", "secret": "set" }
"auth": { "type": "bearer", "secret": "set" }
"auth": { "type": "basic", "username": "hooks", "secret": "set" }
"auth": null
```

The secret itself is write-only: it is sealed with `SECRETS_KEY` (AES-256-GCM, like signing secrets),
never returned, never logged, and reduced to `{ "type": "…" }` in audit meta. `auth` is replaced as a
whole (`PATCH { "auth": { … } }`), cleared with `"auth": null`, and untouched when omitted, with one
exception below.

## Changing the receiver URL

The credential belongs to the receiver it was given for. Moving `url` to another origin (scheme,
host or port) without sending `auth` in the same request drops it, and the custom `headers` with it
unless the request sends those again:

```bash
wcurl -X PATCH $WH/v1/subscriptions/sub_9f2c… -d '{ "url": "https://new-gateway.partner.example/hooks" }'
```

```json
{ "subscription": { "…": "…", "headers": {}, "auth": null }, "authDropped": true, "headersDropped": ["x-tenant"] }
```

The next delivery carries the signature only; the audit event for the patch records
`authDropped: true` and the names in `headersDropped`. A path or query change on the same origin keeps
both (`authDropped: false`, `headersDropped: []`). To move and keep authenticating, send both in one request:

```bash
wcurl -X PATCH $WH/v1/subscriptions/sub_9f2c… -d '{
  "url": "https://new-gateway.partner.example/hooks",
  "auth": { "type": "bearer", "token": "eyJhbGci…" }
}'
```

This is what stops a key that may edit subscriptions from pointing one at a host of its own and
collecting the stored token or password.

## Pitfalls

- Custom `headers` still may not set `Authorization`; use `auth`.
- A token endpoint that returns `expires_in` as a string is treated as absent (300 s cache).
- Mutual TLS (client certificates) is not supported; terminate it at a proxy in front of the receiver.
- The OAuth refresh-on-401 is one retry within the attempt and its timeout; when the first answer took so
  long that less than a second is left, the delivery is `retrying` and the next attempt uses the fresh
  token. A receiver that answers `401` for other
  reasons (wrong audience, missing scope) fails the delivery after the second try.
