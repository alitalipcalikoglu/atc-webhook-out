import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults, key roles, retry schedule', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['console', 'readwrite'], ['dashboard', 'read'], ['ops', 'write'], ['shop-backend', 'publish']]);
  assert.equal(c.secretsKey.length, 32);
  assert.deepEqual(c.retryScheduleSec, [5, 10, 20]);
  assert.equal(c.disableAfterFailures, 2);
  assert.equal(c.deliveryTimeoutMs, 15_000);
  assert.equal(c.prevSecretGraceHours, 24);
  assert.deepEqual(Config.fromEnv(testEnv({ RETRY_SCHEDULE_SEC: '' })).retryScheduleSec, [60, 300, 1800, 7200, 21600, 86400]);
  assert.ok(Object.isFrozen(c));
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ WEBHOOK_API_KEYS: '' }, /WEBHOOK_API_KEYS is required/);
  bad({ WEBHOOK_API_KEYS: 'a:short' }, /at least 32/);
  bad({ WEBHOOK_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ SECRETS_KEY: 'abc' }, /64 hex characters/);
  bad({ RETRY_SCHEDULE_SEC: '10,5' }, /must not decrease/);
  bad({ RETRY_SCHEDULE_SEC: '0' }, />= 1/);
  bad({ RETRY_SCHEDULE_SEC: 'soon' }, /must be an integer/);
  bad({ TARGET_ALLOW_PRIVATE: 'true', TARGET_ALLOWED_HOSTS: '' }, /TARGET_ALLOWED_HOSTS is required/);
  bad({ DELIVERY_TIMEOUT_MS: '500' }, />= 1000/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
  bad({ BODY_LIMIT: '65536' }, /BODY_LIMIT must be at least MAX_EVENT_BYTES \+ 4096/);
  bad({ MAX_EVENT_BYTES: '131072' }, /BODY_LIMIT must be at least/);
});

test('Config: without either variable an event of the largest size fits the body with its envelope', () => {
  const c = Config.fromEnv(testEnv({ BODY_LIMIT: '', MAX_EVENT_BYTES: '' }));
  assert.ok(c.bodyLimit >= c.maxEventBytes + Config.MAX_ENVELOPE_BYTES);
});

test('Config: 0 < HEARTBEAT_MS < LEASE_MS invariant (Stage 6.2)', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ HEARTBEAT_MS: '5000', LEASE_MS: '5000' }, /HEARTBEAT_MS must be less than LEASE_MS/);
  bad({ HEARTBEAT_MS: '6000', LEASE_MS: '5000' }, /HEARTBEAT_MS must be less than LEASE_MS/);
  bad({ HEARTBEAT_MS: '0' }, /HEARTBEAT_MS must be >= 250/);
  bad({ LEASE_MS: '0' }, /LEASE_MS must be >= 2000/);
  const c = Config.fromEnv(testEnv({ HEARTBEAT_MS: '1000', LEASE_MS: '5000' }));
  assert.equal(c.heartbeatMs, 1_000);
  assert.equal(c.leaseMs, 5_000);
});

test('Config: externalCallCeilingMs < drainMs < forceExitMs across the whole DELIVERY_TIMEOUT_MS range (Stage 6.2)', () => {
  for (const deliveryTimeoutMs of [1_000, 15_000, 120_000]) {
    const c = Config.fromEnv(testEnv({ DELIVERY_TIMEOUT_MS: String(deliveryTimeoutMs) }));
    assert.equal(c.externalCallCeilingMs, deliveryTimeoutMs);
    assert.equal(c.drainMs, deliveryTimeoutMs + 5_000);
    assert.equal(c.forceExitMs, deliveryTimeoutMs + c.auditDrainMs + 10_000);
    assert.equal(c.auditDrainMs, 5_000);
    assert.ok(c.externalCallCeilingMs < c.drainMs && c.drainMs < c.forceExitMs);
  }
});

test('Config: SUBSCRIPTION_SEEDS parses name|url|event+event|secret and rejects bad entries', async () => {
  const { Config, ConfigError } = await import('../src/config.js');
  const { testEnv } = await import('./helpers.js');
  const ok = `hub|http://127.0.0.1:3018/v1/hooks/webhook-out|ops.*+order.*|${'s'.repeat(40)}`;
  const c = Config.fromEnv(testEnv({ SUBSCRIPTION_SEEDS: ok }));
  assert.deepEqual([c.subscriptionSeeds[0].name, c.subscriptionSeeds[0].events], ['hub', ['ops.*', 'order.*']]);
  for (const bad of ['hub|http://x|ops.*', `Hub|http://x|ops.*|${'s'.repeat(40)}`, 'hub|ftp://x|ops.*|' + 's'.repeat(40), 'hub|http://x|ops.*|short']) assert.throws(() => Config.fromEnv(testEnv({ SUBSCRIPTION_SEEDS: bad })), ConfigError, bad);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
