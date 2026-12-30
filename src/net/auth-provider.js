import { CallError, HttpCaller as CoreHttpCaller } from '@atc-web/atc-service-core/http';

/** @typedef {import('../types.js').SubscriptionAuth} SubscriptionAuth */

/**
 * Resolves the `Authorization` header a delivery carries for subscriptions that configured a
 * receiver credential. `bearer` and `basic` are static; `oauth2` fetches a client-credentials
 * token from the token URL (RFC 6749 section 4.4, client secret in the Basic header) and caches it
 * per subscription until shortly before it expires. A receiver answering `401` makes the worker
 * drop the cached token and try once more with a fresh one.
 *
 * The token request goes through the same SSRF guard and pinned-socket transport as deliveries and
 * runs inside the delivery's own time budget (`tokenTimeoutMs`, at most {@link TOKEN_TIMEOUT_MS}),
 * so shutdown timers sized against the delivery timeout still hold.
 */
export class AuthProvider {
  static TOKEN_TIMEOUT_MS = 10_000;
  static DEFAULT_EXPIRES_SEC = 300;
  static EXPIRY_MARGIN_MS = 30_000;
  static USER_AGENT = 'atc-webhook-out/1.0';
  /** Token responses carry JWTs well past the 1 KiB delivery snippet. */
  static MAX_TOKEN_RESPONSE = 16_384;

  /**
   * @param {object} deps
   * @param {import('@atc-web/atc-service-core/http').NetGuard} deps.guard
   * @param {() => number} [deps.now]
   */
  constructor({ guard, now = Date.now }) {
    this.guard = guard;
    this.now = now;
    /** Cached tokens by subscription id, with the `updated_at` of the subscription they were fetched for. @type {Map<string, { token: string, expiresAt: number, version: number }>} */
    this.cache = new Map();
  }

  /**
   * The header value for this subscription, or undefined when it has no credential.
   * @param {{ id: string, updated_at: number }} sub
   * @param {SubscriptionAuth|null} auth
   * @param {{ timeoutMs: number, signal?: AbortSignal }} opts `timeoutMs`: what is left of the attempt's budget; the token request takes at most half of it.
   * @returns {Promise<string|undefined>}
   */
  async header(sub, auth, { timeoutMs, signal }) {
    if (auth === null) return undefined;
    if (auth.type === 'bearer') return `Bearer ${auth.token}`;
    if (auth.type === 'basic') return `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
    const cached = this.cache.get(sub.id);
    const now = this.now();
    if (cached && cached.version === Number(sub.updated_at) && cached.expiresAt > now) return `Bearer ${cached.token}`;
    const token = await this.#fetch(auth, Math.min(AuthProvider.TOKEN_TIMEOUT_MS, Math.floor(timeoutMs / 2)), signal);
    this.cache.set(sub.id, { token: token.accessToken, expiresAt: now + token.expiresInSec * 1000 - AuthProvider.EXPIRY_MARGIN_MS, version: Number(sub.updated_at) });
    return `Bearer ${token.accessToken}`;
  }

  /** Forget a cached token (the receiver said 401, or the subscription changed). @param {string} subscriptionId */
  invalidate(subscriptionId) {
    this.cache.delete(subscriptionId);
  }

  /**
   * @param {Extract<SubscriptionAuth, { type: 'oauth2' }>} auth
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ accessToken: string, expiresInSec: number }>}
   */
  async #fetch(auth, timeoutMs, signal) {
    // The token request's budget covers its address lookup: the lookup races it and the request gets what is left.
    const started = performance.now();
    /** @type {import('@atc-web/atc-service-core/http').VettedTarget} */
    let vetted;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      vetted = await this.guard.resolve(auth.tokenUrl, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    } catch (err) {
      const e = /** @type {{ code?: string, message: string, retryable?: boolean }} */ (err);
      // A refused URL is permanent; a lookup that timed out or failed transiently is retried like any token failure.
      if (e.retryable === true) throw new CallError(`oauth2 token request failed: ${e.code === 'TIMEOUT' ? `token endpoint timed out after ${timeoutMs}ms resolving the address` : e.message}`, { retryable: true, code: 'OAUTH_TOKEN' });
      throw new CallError(`oauth2 token url refused: ${e.message}`, { retryable: false, code: 'OAUTH_TOKEN_URL' });
    }
    const left = Math.floor(timeoutMs - (performance.now() - started));
    if (left <= 0) throw new CallError(`oauth2 token request failed: token endpoint timed out after ${timeoutMs}ms resolving the address`, { retryable: true, code: 'OAUTH_TOKEN' });
    const form = new URLSearchParams({ grant_type: 'client_credentials', ...(auth.scope ? { scope: auth.scope } : {}) }).toString();
    const headers = {
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(auth.clientId)}:${encodeURIComponent(auth.clientSecret)}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(form)),
      accept: 'application/json',
      'user-agent': AuthProvider.USER_AGENT,
    };
    let out;
    try {
      out = await CoreHttpCaller.send(vetted, 'POST', headers, form, left, 'token endpoint', { signal, maxResponse: AuthProvider.MAX_TOKEN_RESPONSE });
    } catch (err) {
      const e = /** @type {CallError} */ (err);
      if (e.code === 'TIMEOUT') throw new CallError(`oauth2 token request failed: token endpoint timed out after ${timeoutMs}ms`, { retryable: true, code: 'OAUTH_TOKEN' });
      throw new CallError(`oauth2 token request failed: ${e.message}`, { retryable: e.retryable, code: 'OAUTH_TOKEN', httpStatus: e.httpStatus, retryAfterMs: e.retryAfterMs });
    }
    /** @type {{ access_token?: unknown, expires_in?: unknown, token_type?: unknown }} */
    let body;
    try { body = JSON.parse(out.response); } catch { throw new CallError('oauth2 token response is not JSON', { retryable: true, code: 'OAUTH_TOKEN' }); }
    if (typeof body.access_token !== 'string' || body.access_token.length === 0 || body.access_token.length > 8192) throw new CallError('oauth2 token response has no access_token', { retryable: true, code: 'OAUTH_TOKEN' });
    const expiresInSec = typeof body.expires_in === 'number' && body.expires_in > 0 ? Math.min(body.expires_in, 86_400) : AuthProvider.DEFAULT_EXPIRES_SEC;
    return { accessToken: body.access_token, expiresInSec };
  }
}
