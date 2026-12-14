import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { NetGuard } from '@atc-web/atc-service-core/http';
import { AuthProvider } from '../src/net/auth-provider.js';
import { HttpCaller } from '../src/net/http-caller.js';

/** A receiver counting requests, and a guard whose DNS answers 127.0.0.1 only after `delayMs`. @param {number} delayMs @param {number} [answerAfterMs] */
async function slowDns(delayMs, answerAfterMs = 0) {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"t","expires_in":60}'), answerAfterMs);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), delayMs)));
  const guard = new NetGuard({ allowHttp: true, allowPrivate: true, allowedHosts: ['rx.example'], lookup });
  return { guard, base: `http://rx.example:${port}`, hits: () => hits, close: () => { server.closeAllConnections(); server.close(); } };
}

/** @param {HttpCaller} caller @param {string} url @param {number} timeoutMs */
const deliver = (caller, url, timeoutMs) => caller.call({ url, headers: {}, secrets: ['s'.repeat(32)], body: '{}', event: { id: 'evt_1', type: 'a.b' }, delivery: 'd1', attempt: 1, subscription: 'sub_1', timeoutMs });

test('HttpCaller: a DNS lookup that outlives the delivery timeout fails with retryable TIMEOUT at the deadline and sends nothing', async () => {
  const s = await slowDns(600);
  try {
    const started = performance.now();
    await assert.rejects(deliver(new HttpCaller({ guard: s.guard, timeoutMs: 10_000 }), `${s.base}/hook`, 150), (/** @type {any} */ e) => e.code === 'TIMEOUT' && e.retryable === true && e.statusCode === 504);
    const took = performance.now() - started;
    assert.ok(took >= 140 && took < 500, `ended at the 150 ms budget, took ${Math.round(took)} ms`);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(s.hits(), 0);
  } finally {
    s.close();
  }
});

test('HttpCaller: a slow receiver after a slow lookup times out at the call\'s budget and reports that budget', async () => {
  const s = await slowDns(50, 1000);
  try {
    const started = performance.now();
    await assert.rejects(deliver(new HttpCaller({ guard: s.guard, timeoutMs: 10_000 }), `${s.base}/hook`, 300), (/** @type {any} */ e) => e.code === 'TIMEOUT' && e.message === 'receiver timed out after 300ms');
    const took = performance.now() - started;
    assert.ok(took >= 290 && took < 600, `lookup and request shared 300 ms, took ${Math.round(took)} ms`);
  } finally {
    s.close();
  }
});

test('AuthProvider: an OAuth token URL whose DNS lookup outlives the token budget fails as a retryable OAUTH_TOKEN timeout and sends nothing', async () => {
  const s = await slowDns(600);
  try {
    const auth = new AuthProvider({ guard: s.guard });
    const cred = /** @type {any} */ ({ type: 'oauth2', tokenUrl: `${s.base}/token`, clientId: 'c', clientSecret: 'x' });
    const started = performance.now();
    // The token request gets half of the delivery's 300 ms.
    await assert.rejects(auth.header({ id: 'sub_1', updated_at: 1 }, cred, { timeoutMs: 300 }), (/** @type {any} */ e) => e.code === 'OAUTH_TOKEN' && e.retryable === true && /timed out after 150ms resolving the address/.test(e.message));
    const took = performance.now() - started;
    assert.ok(took >= 140 && took < 500, `ended at the 150 ms token budget, took ${Math.round(took)} ms`);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(s.hits(), 0);
  } finally {
    s.close();
  }
});

test('AuthProvider: a refused token URL stays a permanent OAUTH_TOKEN_URL failure', async () => {
  const auth = new AuthProvider({ guard: new NetGuard({ allowedHosts: ['idp.example'] }) });
  const cred = /** @type {any} */ ({ type: 'oauth2', tokenUrl: 'https://evil.example/token', clientId: 'c', clientSecret: 'x' });
  await assert.rejects(auth.header({ id: 'sub_1', updated_at: 1 }, cred, { timeoutMs: 1000 }), (/** @type {any} */ e) => e.code === 'OAUTH_TOKEN_URL' && e.retryable === false);
});
