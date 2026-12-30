import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Database } from '../src/db.js';
import { FilterMatch } from '../src/domain/filter-match.js';
import { PUBLISH_KEY, RW_KEY, WRITE_KEY, bearer, buildApp, receiver, testConfig } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);

test('migration 5: policy columns with safe defaults, schema version 5, idempotent on reopen', () => {
  const db = new Database(':memory:');
  assert.equal(db.schemaVersion, 5);
  const cols = /** @type {{ name: string, dflt_value: string|null, notnull: number }[]} */ (db.prepare('PRAGMA table_info(subscriptions)').all());
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  assert.equal(byName.retry.notnull, 0);
  assert.equal(byName.timeout_ms.notnull, 0);
  assert.deepEqual([byName.filter.notnull, byName.filter.dflt_value], [1, "'[]'"]);
  assert.deepEqual([byName.max_per_second.notnull, byName.max_per_second.dflt_value], [1, '0']);
  assert.equal(byName.auth_enc.notnull, 0);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'deliveries_subscription_event'").get());
});

test('Config: MAX_DELIVERY_TIMEOUT_MS defaults to DELIVERY_TIMEOUT_MS, must not be below it, and sizes the shutdown budget', () => {
  const c = testConfig({ DELIVERY_TIMEOUT_MS: '15000' });
  assert.deepEqual([c.maxDeliveryTimeoutMs, c.externalCallCeilingMs, c.maxRetryAttempts, c.maxBackoffCapSec], [15_000, 15_000, 20, 86_400]);
  const raised = testConfig({ DELIVERY_TIMEOUT_MS: '15000', MAX_DELIVERY_TIMEOUT_MS: '60000' });
  assert.equal(raised.externalCallCeilingMs, 60_000);
  assert.ok(raised.externalCallCeilingMs < raised.drainMs && raised.drainMs < raised.forceExitMs);
  assert.throws(() => testConfig({ DELIVERY_TIMEOUT_MS: '15000', MAX_DELIVERY_TIMEOUT_MS: '10000' }), /MAX_DELIVERY_TIMEOUT_MS must be >= DELIVERY_TIMEOUT_MS/);
  assert.throws(() => testConfig({ MAX_RETRY_ATTEMPTS: '51' }), /MAX_RETRY_ATTEMPTS/);
});

test('FilterMatch: dot paths, every op, arrays are not traversed, all rules must match', () => {
  const data = { order: { total: 1200, currency: 'TRY', tags: ['vip'], gift: null }, customer: { tier: 'gold' } };
  const ok = (/** @type {unknown} */ rules) => FilterMatch.matches(FilterMatch.normalize(rules), data);
  assert.equal(ok([{ path: 'order.currency', op: 'eq', value: 'TRY' }]), true);
  assert.equal(ok([{ path: 'order.currency', op: 'neq', value: 'TRY' }]), false);
  assert.equal(ok([{ path: 'order.missing', op: 'neq', value: 'TRY' }]), true, 'neq passes on a missing field');
  assert.equal(ok([{ path: 'customer.tier', op: 'in', value: ['gold', 'platinum'] }]), true);
  assert.equal(ok([{ path: 'order.total', op: 'in', value: [1, 2] }]), false);
  assert.equal(ok([{ path: 'order.gift', op: 'exists' }]), true, 'null exists');
  assert.equal(ok([{ path: 'order.coupon', op: 'exists' }]), false);
  assert.equal(ok([{ path: 'order.coupon', op: 'exists', value: false }]), true);
  assert.equal(ok([{ path: 'order.tags.0', op: 'eq', value: 'vip' }]), false, 'arrays are opaque');
  assert.equal(ok([{ path: 'order', op: 'eq', value: 'x' }]), false, 'objects never equal a scalar');
  assert.equal(ok([{ path: 'order.currency', op: 'eq', value: 'TRY' }, { path: 'customer.tier', op: 'eq', value: 'silver' }]), false, 'all rules must match');
  assert.equal(ok([]), true);
  for (const bad of [[{ path: 'a..b', op: 'eq', value: 1 }], [{ path: 'a', op: 'gt', value: 1 }], [{ path: 'a', op: 'in', value: [] }], [{ path: 'a', op: 'eq', value: { x: 1 } }], [{ path: 'a', op: 'exists', value: 'yes' }], Array.from({ length: 21 }, () => ({ path: 'a', op: 'exists' }))]) {
    assert.throws(() => FilterMatch.normalize(bad), /INVALID_FILTER|filter/);
  }
});

test('API: subscription policies validate, round-trip and show the credential as write-only', async (t) => {
  const { app } = await buildApp({ MAX_DELIVERY_TIMEOUT_MS: '30000', MAX_RETRY_ATTEMPTS: '10' });
  t.after(() => app.close());
  const create = (/** @type {object} */ body) => app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: `s-${Math.random()}`, url: 'https://api.partner.example/hook', events: ['*'], ...body } });
  let res = await create({ retry: { maxAttempts: 4, backoffBaseSec: 2, backoffCapSec: 10 }, timeoutMs: 20_000, filter: [{ path: 'order.total', op: 'exists' }], maxPerSecond: 5, auth: { type: 'oauth2', tokenUrl: 'https://api.partner.example/token', clientId: 'cid', clientSecret: 'shh', scope: 'hooks' } });
  assert.equal(res.statusCode, 201, res.body);
  const sub = json(res).subscription;
  assert.deepEqual([sub.retry, sub.timeoutMs, sub.filter, sub.maxPerSecond, sub.auth], [{ maxAttempts: 4, backoffBaseSec: 2, backoffCapSec: 10 }, 20_000, [{ path: 'order.total', op: 'exists', value: true }], 5, { type: 'oauth2', tokenUrl: 'https://api.partner.example/token', clientId: 'cid', scope: 'hooks', secret: 'set' }]);
  assert.ok(!res.body.includes('shh'), 'client secret never leaves the service');
  const defaults = json(await create({})).subscription;
  assert.deepEqual([defaults.retry, defaults.timeoutMs, defaults.filter, defaults.maxPerSecond, defaults.auth], [null, null, [], 0, null]);
  const partial = json(await create({ retry: { maxAttempts: 3 } })).subscription;
  assert.deepEqual(partial.retry, { maxAttempts: 3, backoffBaseSec: 60, backoffCapSec: 3600 }, 'backoff defaults fill in');
  // Bounds come from config.
  assert.equal(json(await create({ retry: { maxAttempts: 11 } })).error.code, 'INVALID_RETRY');
  assert.equal(json(await create({ retry: { maxAttempts: 2, backoffBaseSec: 100, backoffCapSec: 50 } })).error.code, 'INVALID_RETRY');
  assert.equal(json(await create({ timeoutMs: 30_001 })).error.code, 'INVALID_TIMEOUT');
  assert.equal(json(await create({ filter: [{ path: 'a', op: 'in', value: [] }] })).error.code, 'INVALID_FILTER');
  assert.equal(json(await create({ auth: { type: 'oauth2', tokenUrl: 'https://idp.example/token', clientId: 'c', clientSecret: 's' } })).error.code, 'INVALID_AUTH', 'token url obeys the outbound policy (TARGET_ALLOWED_HOSTS)');
  assert.equal(json(await create({ auth: { type: 'bearer' } })).error.code, 'INVALID_AUTH');
  assert.equal((await create({ maxPerSecond: -1 })).statusCode, 400);
  // PATCH: replace whole credential, clear it with null, keep it when omitted.
  res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { description: 'touched' } });
  assert.deepEqual(json(res).subscription.auth, sub.auth, 'omitted auth stays');
  res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { auth: { type: 'basic', username: 'u', password: 'p' }, retry: null, timeoutMs: null } });
  assert.deepEqual([json(res).subscription.auth, json(res).subscription.retry, json(res).subscription.timeoutMs], [{ type: 'basic', username: 'u', secret: 'set' }, null, null]);
  res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { auth: null } });
  assert.equal(json(res).subscription.auth, null);
});

test('Worker: a subscription retry policy sets the attempt count and exponential, capped delays; the server schedule stays for others', async (t) => {
  const rx = await receiver(() => ({ status: 503 }));
  t.after(rx.close);
  const { app, worker, clock, deliveries } = await buildApp();
  t.after(() => app.close());
  const own = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'own', url: `${rx.url}/a`, events: ['*'], retry: { maxAttempts: 3, backoffBaseSec: 2, backoffCapSec: 3 } } })).subscription;
  const srv = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'srv', url: `${rx.url}/b`, events: ['*'] } })).subscription;
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  const [dOwn] = deliveries.list({ subscriptionId: own.id }, { limit: 10 });
  const [dSrv] = deliveries.list({ subscriptionId: srv.id }, { limit: 10 });
  assert.deepEqual([dOwn.max_attempts, dSrv.max_attempts], [3, 4], 'own policy vs RETRY_SCHEDULE_SEC 5,10,20');
  await worker.tick();
  let a = /** @type {import('../src/types.js').DeliveryRow} */ (deliveries.get(dOwn.id));
  let b = /** @type {import('../src/types.js').DeliveryRow} */ (deliveries.get(dSrv.id));
  assert.deepEqual([a.status, Number(a.next_attempt_at) - clock.now(), b.status, Number(b.next_attempt_at) - clock.now()], ['retrying', 2_000, 'retrying', 5_000]);
  clock.advance(5_000);
  await worker.tick();
  a = /** @type {import('../src/types.js').DeliveryRow} */ (deliveries.get(dOwn.id));
  assert.deepEqual([a.attempt, a.status, Number(a.next_attempt_at) - clock.now()], [2, 'retrying', 3_000], 'base 2 × 2 = 4 capped at 3');
  clock.advance(3_000);
  await worker.tick();
  a = /** @type {import('../src/types.js').DeliveryRow} */ (deliveries.get(dOwn.id));
  assert.deepEqual([a.attempt, a.status], [3, 'failed'], 'exhausted after maxAttempts');
});

test('Worker: maxPerSecond holds back due deliveries per subscription, refills with time and counts throttling', async (t) => {
  const rx = await receiver(() => ({ status: 200 }));
  t.after(rx.close);
  const { app, worker, clock, deliveries } = await buildApp({ WORKER_CONCURRENCY: '16', SUBSCRIPTION_CONCURRENCY_MAX: '16' });
  t.after(() => app.close());
  const slow = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'slow', url: `${rx.url}/s`, events: ['*'], maxPerSecond: 2 } })).subscription;
  const fast = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'fast', url: `${rx.url}/f`, events: ['*'] } })).subscription;
  for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: { i } } });
  await worker.tick();
  const done = (/** @type {string} */ id) => deliveries.list({ subscriptionId: id, status: 'succeeded' }, { limit: 10 }).length;
  assert.deepEqual([done(slow.id), done(fast.id)], [2, 5], 'two tokens spent, the unlimited subscription drains');
  await worker.tick();
  assert.deepEqual([done(slow.id), worker.counters.throttled], [2, 6], 'same instant: bucket empty; three rows waited in each of the two passes');
  clock.advance(500);
  await worker.tick();
  assert.equal(done(slow.id), 3, 'half a second refills one token');
  clock.advance(5_000);
  await worker.tick();
  assert.equal(done(slow.id), 5);
  let res = await app.inject({ url: '/metrics', headers: bearer(RW_KEY) });
  assert.match(res.body, /webhook_out_throttled_total \d+/);
  // Dropping the limit forgets the bucket.
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${slow.id}`, headers: bearer(RW_KEY), payload: { maxPerSecond: 0 } });
  worker.allowances(clock.now());
  assert.equal(worker.buckets.size, 0);
});

test('Worker: payload filters decide at publish, replay and bulk redeliver; filtered-out events leave no delivery', async (t) => {
  const rx = await receiver(() => ({ status: 200 }));
  t.after(rx.close);
  const { app, deliveries, clock } = await buildApp();
  t.after(() => app.close());
  const vip = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'vip', url: `${rx.url}/v`, events: ['order.*'], filter: [{ path: 'customer.tier', op: 'in', value: ['gold', 'platinum'] }, { path: 'order.total', op: 'exists' }] } })).subscription;
  const all = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'all', url: `${rx.url}/a`, events: ['order.*'] } })).subscription;
  let res = await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'order.paid', data: { customer: { tier: 'gold' }, order: { total: 10 } } } });
  assert.equal(json(res).deliveries, 2);
  res = await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'order.paid', data: { customer: { tier: 'bronze' }, order: { total: 10 } } } });
  assert.equal(json(res).deliveries, 1, 'only the unfiltered subscription');
  assert.deepEqual([deliveries.list({ subscriptionId: vip.id }, { limit: 10 }).length, deliveries.list({ subscriptionId: all.id }, { limit: 10 }).length], [1, 2]);
  clock.advance(1_000);
  res = await app.inject({ method: 'POST', url: `/v1/subscriptions/${vip.id}/replay`, headers: bearer(WRITE_KEY), payload: { from: '2026-09-17T09:00:00Z' } });
  assert.equal(json(res).queued, 1, 'replay honours the filter too');
});

test('API: bulk redeliver is paged by seq, filters by type, skips settled or active pairs and is idempotent', async (t) => {
  const rx = await receiver((req) => ({ status: req.url === '/flaky' ? 500 : 200 }));
  t.after(rx.close);
  const { app, worker, clock, deliveries } = await buildApp({ DISABLE_AFTER_FAILURES: '100' });
  t.after(() => app.close());
  const sub = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'flaky', url: `${rx.url}/flaky`, events: ['order.*'], retry: { maxAttempts: 1 } } })).subscription;
  for (const type of ['order.paid', 'order.paid', 'order.shipped']) await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type, data: {} } });
  clock.advance(1_000);
  // An event this subscription never got: created while it was paused.
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { enabled: false } });
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'order.paid', data: { late: true } } });
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { enabled: true } });
  await worker.tick();
  clock.advance(1_000);
  assert.equal(deliveries.list({ subscriptionId: sub.id, status: 'failed' }, { limit: 10 }).length, 3, 'maxAttempts 1: three failed, no retry');
  const since = new Date(clock.now() - 60_000).toISOString();
  let res = await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, limit: 2 } });
  assert.equal(res.statusCode, 202, res.body);
  let page = json(res);
  assert.deepEqual([page.scanned, page.queued, page.skipped, typeof page.nextCursor], [2, 2, 0, 'string']);
  res = await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, limit: 2, cursor: page.nextCursor } });
  page = json(res);
  assert.deepEqual([page.scanned, page.queued, page.skipped, typeof page.nextCursor], [2, 2, 0, 'string'], 'second page: the shipped event and the late event');
  res = await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, limit: 2, cursor: page.nextCursor } });
  assert.deepEqual([json(res).scanned, json(res).nextCursor], [0, null], 'a short page ends the window');
  // Regression: the redeliver cursor is the core opaque cursor; the old integer form, garbage and wrong shapes are refused.
  assert.equal((await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, cursor: 3 } })).statusCode, 400, 'integer cursor');
  for (const bad of ['3', 'garbage', Buffer.from('{"seq":0}').toString('base64url'), Buffer.from('{"id":3}').toString('base64url')]) {
    const r = await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, cursor: bad } });
    assert.deepEqual([r.statusCode, r.json().error.code], [400, 'INVALID_CURSOR'], bad);
  }
  assert.equal(deliveries.list({ subscriptionId: sub.id, status: 'pending' }, { limit: 10 }).length, 4);
  res = await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since } });
  assert.deepEqual([json(res).queued, json(res).skipped], [0, 4], 'idempotent: pending pairs are skipped');
  // Type filter and validation.
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { url: `${rx.url}/ok` } });
  await worker.tick();
  assert.equal(deliveries.list({ subscriptionId: sub.id, status: 'succeeded' }, { limit: 10 }).length, 4);
  res = await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, types: ['order.shipped'] } });
  assert.deepEqual([json(res).queued, json(res).skipped], [0, 1], 'succeeded pairs are never redelivered in bulk');
  assert.equal(json(await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, until: since } })).error.code, 'INVALID_RANGE');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(WRITE_KEY), payload: { since, limit: 1001 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/subscriptions/${sub.id}/redeliver`, headers: bearer(PUBLISH_KEY), payload: { since } })).statusCode, 403);
});

/**
 * A token endpoint plus a protected receiver in one server: the receiver accepts only the current
 * token and the token endpoint counts its calls.
 */
async function idp() {
  let issued = 0;
  /** @type {string[]} */
  const accepted = [];
  /** @type {{ url: string, authorization: string|undefined, body: string }[]} */
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization, body });
      if (req.url === '/token') {
        issued++;
        const token = `tok-${issued}`;
        accepted.splice(0, accepted.length, token);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      // Only /protected checks the OAuth token; the basic and bearer paths just record what they got.
      const ok = req.url !== '/protected' || accepted.includes(String(req.headers.authorization).replace('Bearer ', ''));
      res.writeHead(ok ? 200 : 401);
      res.end(ok ? '{"ok":true}' : '{"error":"invalid_token"}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { url: `http://127.0.0.1:${port}`, seen, revoke: () => accepted.splice(0, accepted.length), issuedCount: () => issued, close: () => new Promise((resolve) => server.close(() => resolve(undefined))) };
}

test('Worker: receiver auth — bearer and basic headers, OAuth2 client credentials with a cached token and one refresh after 401', async (t) => {
  const srv = await idp();
  t.after(srv.close);
  const { app, worker, clock } = await buildApp({ TARGET_ALLOW_HTTP: 'true', TARGET_ALLOW_PRIVATE: 'true' });
  t.after(() => app.close());
  const mk = (/** @type {object} */ auth, /** @type {string} */ path) => app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: `s${path.replace('/', '-')}`, url: `${srv.url}${path}`, events: ['*'], auth } });
  const oauth = json(await mk({ type: 'oauth2', tokenUrl: `${srv.url}/token`, clientId: 'cid', clientSecret: 'sec', scope: 'hooks' }, '/protected')).subscription;
  assert.deepEqual(oauth.auth, { type: 'oauth2', tokenUrl: `${srv.url}/token`, clientId: 'cid', scope: 'hooks', secret: 'set' });
  const basic = json(await mk({ type: 'basic', username: 'u', password: 'p:w' }, '/basic')).subscription;
  const bearerSub = json(await mk({ type: 'bearer', token: 'static-token' }, '/bearer')).subscription;
  assert.ok(basic.id && bearerSub.id);
  // The first publish fetches a token once; the second reuses it.
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  const tokenCalls = () => srv.seen.filter((s) => s.url === '/token');
  assert.equal(tokenCalls().length, 1);
  assert.equal(tokenCalls()[0].authorization, `Basic ${Buffer.from('cid:sec').toString('base64')}`);
  assert.equal(tokenCalls()[0].body, 'grant_type=client_credentials&scope=hooks');
  assert.equal(srv.seen.find((s) => s.url === '/protected')?.authorization, 'Bearer tok-1');
  assert.equal(srv.seen.find((s) => s.url === '/basic')?.authorization, `Basic ${Buffer.from('u:p:w').toString('base64')}`);
  assert.equal(srv.seen.find((s) => s.url === '/bearer')?.authorization, 'Bearer static-token');
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  assert.equal(tokenCalls().length, 1, 'cached token reused');
  // Revoked at the IdP: the receiver says 401, the worker refreshes once and the same attempt succeeds.
  srv.revoke();
  srv.seen.length = 0;
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  const protectedCalls = srv.seen.filter((s) => s.url === '/protected');
  assert.deepEqual(protectedCalls.map((c) => c.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  assert.equal(tokenCalls().length, 1);
  assert.equal(worker.counters.succeeded, 9, 'every delivery of three publishes to three subscriptions succeeded; the 401 never became an attempt outcome');
  // A new credential (updated_at changes) drops the cached token even before it expires.
  clock.advance(1_000);
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${oauth.id}`, headers: bearer(RW_KEY), payload: { auth: { type: 'oauth2', tokenUrl: `${srv.url}/token`, clientId: 'cid2', clientSecret: 'sec2' } } });
  srv.seen.length = 0;
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  assert.equal(tokenCalls()[0]?.authorization, `Basic ${Buffer.from('cid2:sec2').toString('base64')}`);
  assert.equal(tokenCalls()[0]?.body, 'grant_type=client_credentials');
  // Audit meta never carries the secret.
  const { WebhookApi } = await import('../src/http/webhook-api.js');
  assert.deepEqual(WebhookApi.auditPatch({ auth: { type: 'bearer', token: 't' }, headers: { 'x-a': 'v' } }), { auth: { type: 'bearer' }, headers: ['x-a'] });
});

test('Worker: a subscription timeoutMs applies per attempt; the OAuth token request shares the budget', async (t) => {
  const rx = await receiver(() => ({ status: 200, delayMs: 400 }));
  t.after(rx.close);
  const { app, worker, deliveries } = await buildApp({ DELIVERY_TIMEOUT_MS: '5000', MAX_DELIVERY_TIMEOUT_MS: '5000' });
  t.after(() => app.close());
  const quick = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'q', url: `${rx.url}/q`, events: ['*'], timeoutMs: 1000 } })).subscription;
  const patient = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'p', url: `${rx.url}/p`, events: ['*'] } })).subscription;
  assert.ok(quick.id);
  // Use a real clock for this one: the receiver's delay must be measured by the caller's socket timeout.
  const realNow = Date.now;
  worker.now = realNow;
  worker.caller.now = realNow;
  const slowRx = await receiver(() => ({ status: 200, delayMs: 1_500 }));
  t.after(slowRx.close);
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${quick.id}`, headers: bearer(RW_KEY), payload: { url: `${slowRx.url}/q` } });
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  const q = deliveries.list({ subscriptionId: quick.id }, { limit: 1 })[0];
  const p = deliveries.list({ subscriptionId: patient.id }, { limit: 1 })[0];
  assert.deepEqual([q.status, p.status], ['retrying', 'succeeded']);
  assert.match(String(JSON.parse(q.attempts)[0].error), /timed out/);
});

test('Security: a url on another origin drops the stored credential unless auth comes with it; same-origin changes keep it', async (t) => {
  const srv = await idp();
  t.after(srv.close);
  const other = await receiver(() => ({ status: 200 }));
  t.after(other.close);
  const { app, worker } = await buildApp();
  t.after(() => app.close());
  const sub = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 's', url: `${srv.url}/bearer`, events: ['*'], auth: { type: 'bearer', token: 'static-token' } } })).subscription;
  // Same origin, new path: credential kept.
  let res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { url: `${srv.url}/bearer2` } });
  assert.deepEqual([json(res).authDropped, json(res).subscription.auth], [false, { type: 'bearer', secret: 'set' }]);
  // Another origin (the attacker's host) without auth: credential gone, the next delivery is unauthenticated.
  res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { url: `${other.url}/steal` } });
  assert.deepEqual([res.statusCode, json(res).authDropped, json(res).subscription.auth], [200, true, null]);
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  assert.equal(other.received.length, 1);
  assert.equal(other.received[0].headers.authorization, undefined, 'no Authorization header reaches the new host');
  assert.ok(other.received[0].headers['x-webhook-signature'], 'the signature still does');
  // url + auth in one request: the new credential is stored for the new origin.
  res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { url: `${srv.url}/bearer`, auth: { type: 'basic', username: 'u', password: 'p' } } });
  assert.deepEqual([json(res).authDropped, json(res).subscription.auth], [false, { type: 'basic', username: 'u', secret: 'set' }]);
  // No credential stored: a move is not a drop.
  await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { auth: null } });
  res = await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload: { url: `${other.url}/plain` } });
  assert.equal(json(res).authDropped, false);
});

test('Security: a url on another origin removes the custom headers too, unless the same request sets them', async (t) => {
  const first = await receiver(() => ({ status: 200 }));
  t.after(first.close);
  const other = await receiver(() => ({ status: 200 }));
  t.after(other.close);
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, batchSize: 100, flushMs: 3_600_000 });
  const { app, worker } = await buildApp({}, { audit });
  t.after(() => app.close());
  const sub = json(await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 's', url: `${first.url}/a`, events: ['*'], headers: { 'X-Api-Key': 'receiver-secret', 'X-Tenant': 'shop' } } })).subscription;
  const patch = async (/** @type {object} */ payload) => json(await app.inject({ method: 'PATCH', url: `/v1/subscriptions/${sub.id}`, headers: bearer(RW_KEY), payload }));
  let out = await patch({ url: `${first.url}/b` });
  assert.deepEqual([out.headersDropped, out.subscription.headers], [[], { 'x-api-key': 'receiver-secret', 'x-tenant': 'shop' }], 'same origin keeps them');
  out = await patch({ url: `${other.url}/steal` });
  assert.deepEqual([out.headersDropped, out.subscription.headers, out.authDropped], [['x-api-key', 'x-tenant'], {}, false]);
  await app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await worker.tick();
  assert.deepEqual([other.received.length, other.received[0].headers['x-api-key']], [1, undefined]);
  const event = audit.buffer.filter((e) => e.action === 'atc-webhook-out.subscription.update').at(-1);
  assert.deepEqual(/** @type {any} */ (event?.meta).headersDropped, ['x-api-key', 'x-tenant']);
  assert.ok(!JSON.stringify(audit.buffer).includes('receiver-secret'), 'names only');
  out = await patch({ url: `${first.url}/c`, headers: { 'x-api-key': 'new' } });
  assert.deepEqual([out.headersDropped, out.subscription.headers], [[], { 'x-api-key': 'new' }], 'sent together they are stored');
});

test('regression: the call after a 401 runs on what is left of the attempt, and is left to the next attempt when too little is', async (t) => {
  const srv = await idp();
  t.after(srv.close);
  const { app, worker, deliveries, clock } = await buildApp({ DELIVERY_TIMEOUT_MS: '10000' });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/v1/subscriptions', headers: bearer(RW_KEY), payload: { name: 'o', url: `${srv.url}/protected`, events: ['*'], auth: { type: 'oauth2', tokenUrl: `${srv.url}/token`, clientId: 'cid', clientSecret: 'sec' } } });
  let mono = 0;
  worker.monotonic = () => mono;
  /** @type {number[]} */
  const budgets = [];
  let slow = 0;
  const call = worker.caller.call.bind(worker.caller);
  worker.caller.call = async (/** @type {any} */ c) => { budgets.push(c.timeoutMs); mono += slow; return call(c); };
  const publish = () => app.inject({ method: 'POST', url: '/v1/events', headers: bearer(PUBLISH_KEY), payload: { type: 'x', data: {} } });
  await publish();
  await worker.tick(); // caches a token

  srv.revoke();
  budgets.length = 0;
  slow = 7_000;
  await publish();
  await worker.tick();
  assert.deepEqual(budgets, [10_000, 3_000], 'both calls fit into the one timeout shutdown waits for');
  assert.equal(deliveries.list({}, { limit: 1 })[0].status, 'succeeded');

  srv.revoke();
  budgets.length = 0;
  slow = 9_500;
  await publish();
  await worker.tick();
  let d = deliveries.list({}, { limit: 1 })[0];
  assert.deepEqual([budgets.length, d.status, d.http_status], [1, 'retrying', 401], 'no second call that could be cut off half way');
  clock.advance(5_000);
  await worker.tick();
  d = deliveries.list({}, { limit: 1 })[0];
  assert.deepEqual([d.status, d.attempt], ['succeeded', 2], 'the next attempt fetched a fresh token');
});
