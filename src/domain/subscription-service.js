import { Ids } from '@atc-web/atc-service-core/ids';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { SecretBox } from '../crypto/secret-box.js';
import { WebhookError } from './errors.js';
import { EventMatch } from './event-match.js';
import { FilterMatch } from './filter-match.js';

/** @typedef {import('../types.js').SubscriptionRow} SubscriptionRow */
/** @typedef {import('../types.js').SubscriptionStatus} SubscriptionStatus */
/** @typedef {import('../types.js').RetryPolicy} RetryPolicy */
/** @typedef {import('../types.js').FilterRule} FilterRule */
/** @typedef {import('../types.js').SubscriptionAuth} SubscriptionAuth */

/**
 * The credential as the API shows it: kind and the non-secret parts; `secret: 'set'` stands in for
 * the secret, which is write-only.
 * @typedef {{ type: 'oauth2', tokenUrl: string, clientId: string, scope: string|null, secret: 'set' }|{ type: 'bearer', secret: 'set' }|{ type: 'basic', username: string, secret: 'set' }} AuthSummary
 */

/**
 * @typedef {object} SubscriptionInput
 * @property {string} name
 * @property {string} url
 * @property {string[]} events
 * @property {string} [description]
 * @property {Record<string, string>} [headers]
 * @property {boolean} [enabled]
 * @property {boolean} [ordered]  Best-effort ordered delivery (Stage 10). Default false.
 * @property {Partial<RetryPolicy>|null} [retry]  Own retry policy; null = the server schedule.
 * @property {number|null} [timeoutMs]  Own per-attempt timeout; null = DELIVERY_TIMEOUT_MS.
 * @property {unknown[]} [filter]  Payload rules, all of which an event's data must match.
 * @property {number} [maxPerSecond]  Deliveries per second to this receiver, 0 = unlimited.
 * @property {SubscriptionAuth|null} [auth]  Receiver credential; null = signature only.
 */

/** Subscription lifecycle: validation, secrets (sealed at rest), rotation, pause and resume. */
export class SubscriptionService {
  static MAX_HEADERS = 10;
  static MAX_PER_SECOND = 10_000;
  static DEFAULT_BACKOFF_BASE_SEC = 60;
  static DEFAULT_BACKOFF_CAP_SEC = 3_600;

  /**
   * @param {object} deps
   * @param {import('../store/subscription-store.js').SubscriptionStore} deps.subscriptions
   * @param {import('@atc-web/atc-service-core/http').NetGuard} deps.guard
   * @param {SecretBox} deps.box
   * @param {{ prevSecretGraceHours: number, maxDeliveryTimeoutMs: number, maxRetryAttempts: number, maxBackoffCapSec: number }} deps.options
   * @param {() => number} [deps.now]
   */
  constructor({ subscriptions, guard, box, options, now = Date.now }) {
    this.subscriptions = subscriptions;
    this.guard = guard;
    this.box = box;
    this.options = options;
    this.now = now;
  }

  /**
   * @param {SubscriptionInput} input
   * @param {string} actor
   * @param {string} [secretOverride] A secret chosen by the operator (seeded subscriptions); otherwise generated.
   * @returns {{ row: SubscriptionRow, secret: string }} The secret is shown once.
   */
  create(input, actor, secretOverride) {
    if (this.subscriptions.byName(input.name)) throw new WebhookError('SUBSCRIPTION_EXISTS', `subscription "${input.name}" already exists`);
    const now = this.now();
    const secret = secretOverride ?? SecretBox.generate();
    /** @type {SubscriptionRow} */
    const row = {
      id: Ids.create('sub'),
      name: input.name,
      description: input.description ?? '',
      url: this.#url(input.url),
      events: JSON.stringify(EventMatch.normalize(input.events)),
      headers: JSON.stringify(SubscriptionService.#headers(input.headers)),
      secret_enc: this.box.seal(secret),
      prev_secret_enc: null,
      prev_until: null,
      status: input.enabled === false ? 'paused' : 'active',
      consecutive_failures: 0,
      last_delivery_at: null,
      last_status: null,
      created_by: actor,
      created_at: now,
      updated_at: now,
      ordered: input.ordered ? 1 : 0,
      retry: input.retry === undefined || input.retry === null ? null : JSON.stringify(this.#retry(input.retry)),
      timeout_ms: input.timeoutMs === undefined || input.timeoutMs === null ? null : this.#timeout(input.timeoutMs),
      filter: JSON.stringify(FilterMatch.normalize(input.filter ?? [])),
      max_per_second: SubscriptionService.#rate(input.maxPerSecond),
      auth_enc: input.auth === undefined || input.auth === null ? null : this.box.seal(JSON.stringify(this.#auth(input.auth))),
    };
    return { row: this.subscriptions.insert(row), secret };
  }

  /**
   * Create the seeded subscriptions that do not exist yet; never touches an existing one.
   * @param {readonly { name: string, url: string, events: readonly string[], secret: string }[]} seeds
   * @returns {string[]} names created
   */
  seed(seeds) {
    const created = [];
    for (const x of seeds) {
      if (this.subscriptions.byName(x.name)) continue;
      this.create({ name: x.name, description: 'created from SUBSCRIPTION_SEEDS', url: x.url, events: [...x.events] }, 'SUBSCRIPTION_SEEDS', x.secret);
      created.push(x.name);
    }
    return created;
  }

  /** @param {string} id */
  get(id) {
    return this.subscriptions.require(id);
  }

  /**
   * @param {{ q?: string, status?: string, event?: string }} filter
   * @param {{ limit: number, cursor?: string }} page
   */
  list(filter, { limit, cursor }) {
    const after = cursor === undefined ? undefined : Cursor.decode(cursor, SubscriptionService.#isNameCursor).name;
    const rows = this.subscriptions.list(filter, { limit: limit + 1, after });
    return Page.of(rows, limit, (last) => ({ name: last.name }));
  }

  /**
   * Shape of the subscription list's opaque cursor: `{ name }` of the last subscription on the page.
   * @param {Record<string, unknown>} p
   * @returns {p is { name: string }}
   */
  static #isNameCursor(p) {
    return typeof p.name === 'string' && p.name.length <= 80 && /^[a-z0-9]+([.\-_][a-z0-9]+)*$/.test(p.name);
  }

  /**
   * Partial update; see {@link patch} for the credential rule. Returns the row alone.
   * @param {string} id
   * @param {Partial<SubscriptionInput>} patch
   */
  update(id, patch) {
    return this.patch(id, patch).row;
  }

  /**
   * Partial update. `enabled: true` resumes (also from the automatic `disabled` state and resets
   * the failure counter); `enabled: false` pauses.
   *
   * Credential rule: a stored `auth` and the custom `headers` (an `X-Api-Key` is as good as a bearer
   * token) are bound to the receiver's origin. When `url` moves to another origin (scheme, host or
   * port), whichever of the two the request does not carry is dropped (`authDropped: true`,
   * `headersDropped: [names]`), so a caller who can edit a subscription cannot point it at a host of
   * their own and collect what was meant for the old receiver. A path or query change on the same
   * origin keeps both; sending them together with `url` stores the new ones. `auth` itself
   * is always replaced whole with its secret, never patched field by field, so an OAuth `tokenUrl`
   * cannot change while the old `clientSecret` stays.
   * @param {string} id
   * @param {Partial<SubscriptionInput>} patch
   * @returns {{ row: SubscriptionRow, authDropped: boolean, headersDropped: string[] }}
   */
  patch(id, patch) {
    const row = this.subscriptions.require(id);
    if (patch.name !== undefined && patch.name !== row.name && this.subscriptions.byName(patch.name)) throw new WebhookError('SUBSCRIPTION_EXISTS', `subscription "${patch.name}" already exists`);
    /** @type {SubscriptionStatus} */
    let status = row.status;
    let failures = row.consecutive_failures;
    if (patch.enabled === true && row.status !== 'active') { status = 'active'; failures = 0; }
    if (patch.enabled === false) status = 'paused';
    // A new address is a new receiver: failures of the old one must not count toward disabling it.
    if (patch.url !== undefined && patch.url !== row.url) failures = 0;
    const url = patch.url === undefined ? row.url : this.#url(patch.url);
    const moved = new URL(url).origin !== new URL(row.url).origin;
    const authDropped = moved && patch.auth === undefined && row.auth_enc !== null;
    const headersDropped = moved && patch.headers === undefined ? Object.keys(JSON.parse(row.headers)) : [];
    const updated = this.subscriptions.update({
      ...row,
      name: patch.name ?? row.name,
      description: patch.description ?? row.description,
      url,
      events: patch.events === undefined ? row.events : JSON.stringify(EventMatch.normalize(patch.events)),
      headers: headersDropped.length ? '{}' : patch.headers === undefined ? row.headers : JSON.stringify(SubscriptionService.#headers(patch.headers)),
      status,
      consecutive_failures: failures,
      updated_at: this.now(),
      ordered: patch.ordered === undefined ? row.ordered : (patch.ordered ? 1 : 0),
      retry: patch.retry === undefined ? row.retry : patch.retry === null ? null : JSON.stringify(this.#retry(patch.retry)),
      timeout_ms: patch.timeoutMs === undefined ? row.timeout_ms : patch.timeoutMs === null ? null : this.#timeout(patch.timeoutMs),
      filter: patch.filter === undefined ? row.filter : JSON.stringify(FilterMatch.normalize(patch.filter)),
      max_per_second: patch.maxPerSecond === undefined ? row.max_per_second : SubscriptionService.#rate(patch.maxPerSecond),
      // The credential is replaced whole or cleared; it is never patched field by field and never read back.
      auth_enc: authDropped || patch.auth === null ? null : patch.auth === undefined ? row.auth_enc : this.box.seal(JSON.stringify(this.#auth(patch.auth))),
    });
    return { row: updated, authDropped, headersDropped };
  }

  /** The receiver credential, opened for the worker; null when the subscription relies on the signature alone. @param {SubscriptionRow} row @returns {SubscriptionAuth|null} */
  authOf(row) {
    return row.auth_enc === null ? null : JSON.parse(this.box.open(row.auth_enc));
  }

  /** What the API may show of the credential. @param {SubscriptionRow} row @returns {AuthSummary|null} */
  authSummary(row) {
    const a = this.authOf(row);
    if (a === null) return null;
    if (a.type === 'oauth2') return { type: 'oauth2', tokenUrl: a.tokenUrl, clientId: a.clientId, scope: a.scope ?? null, secret: 'set' };
    if (a.type === 'basic') return { type: 'basic', username: a.username, secret: 'set' };
    return { type: 'bearer', secret: 'set' };
  }

  /** The subscription's own retry policy, or null for the server schedule. @param {SubscriptionRow} row @returns {RetryPolicy|null} */
  static retryOf(row) {
    return row.retry === null ? null : JSON.parse(row.retry);
  }

  /** @param {SubscriptionRow} row @returns {FilterRule[]} */
  static filterOf(row) {
    return JSON.parse(row.filter);
  }

  /** @param {Partial<RetryPolicy>} r @returns {RetryPolicy} */
  #retry(r) {
    const policy = { backoffBaseSec: SubscriptionService.DEFAULT_BACKOFF_BASE_SEC, backoffCapSec: SubscriptionService.DEFAULT_BACKOFF_CAP_SEC, ...r };
    const int = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isInteger(v);
    if (!int(policy.maxAttempts) || /** @type {number} */ (policy.maxAttempts) < 1 || /** @type {number} */ (policy.maxAttempts) > this.options.maxRetryAttempts) throw new WebhookError('INVALID_RETRY', `retry.maxAttempts must be an integer between 1 and ${this.options.maxRetryAttempts}`);
    if (!int(policy.backoffCapSec) || policy.backoffCapSec < 1 || policy.backoffCapSec > this.options.maxBackoffCapSec) throw new WebhookError('INVALID_RETRY', `retry.backoffCapSec must be an integer between 1 and ${this.options.maxBackoffCapSec}`);
    if (!int(policy.backoffBaseSec) || policy.backoffBaseSec < 1 || policy.backoffBaseSec > policy.backoffCapSec) throw new WebhookError('INVALID_RETRY', 'retry.backoffBaseSec must be an integer between 1 and retry.backoffCapSec');
    return /** @type {RetryPolicy} */ (policy);
  }

  /** @param {number} ms */
  #timeout(ms) {
    if (!Number.isInteger(ms) || ms < 1000 || ms > this.options.maxDeliveryTimeoutMs) throw new WebhookError('INVALID_TIMEOUT', `timeoutMs must be between 1000 and ${this.options.maxDeliveryTimeoutMs} (MAX_DELIVERY_TIMEOUT_MS)`);
    return ms;
  }

  /** @param {number|undefined} rate */
  static #rate(rate) {
    if (rate === undefined) return 0;
    if (!Number.isInteger(rate) || rate < 0 || rate > SubscriptionService.MAX_PER_SECOND) throw new WebhookError('INVALID_RATE', `maxPerSecond must be an integer between 0 and ${SubscriptionService.MAX_PER_SECOND}`);
    return rate;
  }

  /**
   * Validate a receiver credential. The token URL of an OAuth client goes through the same outbound
   * policy as a delivery URL.
   * @param {unknown} raw @returns {SubscriptionAuth}
   */
  #auth(raw) {
    const a = /** @type {Record<string, unknown>} */ (raw);
    const str = (/** @type {string} */ field, /** @type {number} */ max, required = true) => {
      const v = a[field];
      if (v === undefined || v === '') { if (required) throw new WebhookError('INVALID_AUTH', `auth.${field} is required for ${a.type}`); return undefined; }
      if (typeof v !== 'string' || v.length > max || !/^[\x20-\x7e]*$/.test(v)) throw new WebhookError('INVALID_AUTH', `auth.${field} must be printable ASCII up to ${max} characters`);
      return v;
    };
    switch (a.type) {
      case 'oauth2': {
        let tokenUrl;
        try { tokenUrl = this.guard.check(/** @type {string} */ (str('tokenUrl', 2048))).href; } catch (err) { throw new WebhookError('INVALID_AUTH', `auth.tokenUrl: ${/** @type {Error} */ (err).message}`); }
        const scope = str('scope', 500, false);
        return { type: 'oauth2', tokenUrl, clientId: /** @type {string} */ (str('clientId', 200)), clientSecret: /** @type {string} */ (str('clientSecret', 1000)), ...(scope === undefined ? {} : { scope }) };
      }
      case 'bearer': return { type: 'bearer', token: /** @type {string} */ (str('token', 4096)) };
      case 'basic': return { type: 'basic', username: /** @type {string} */ (str('username', 200)), password: /** @type {string} */ (str('password', 1000)) };
      default: throw new WebhookError('INVALID_AUTH', 'auth.type must be one of oauth2, bearer, basic');
    }
  }

  /** Deletes the subscription and, by cascade, its deliveries. @param {string} id */
  remove(id) {
    if (!this.subscriptions.delete(id)) throw new WebhookError('SUBSCRIPTION_NOT_FOUND', `subscription "${id}" not found`);
  }

  /**
   * New secret now; the previous one keeps signing a second `v1` for the grace period.
   * @param {string} id
   * @returns {{ row: SubscriptionRow, secret: string, previousValidUntil: string|null }}
   */
  rotate(id) {
    const row = this.subscriptions.require(id);
    const now = this.now();
    const secret = SecretBox.generate();
    const grace = this.options.prevSecretGraceHours * 3_600_000;
    const updated = this.subscriptions.update({ ...row, secret_enc: this.box.seal(secret), prev_secret_enc: grace ? row.secret_enc : null, prev_until: grace ? now + grace : null, updated_at: now });
    return { row: updated, secret, previousValidUntil: updated.prev_until === null ? null : new Date(updated.prev_until).toISOString() };
  }

  /**
   * Secrets to sign with: the current one, plus the previous one while its grace lasts.
   * @param {SubscriptionRow} row
   */
  signingSecrets(row) {
    const out = [this.box.open(row.secret_enc)];
    if (row.prev_secret_enc && row.prev_until !== null && row.prev_until > this.now()) out.push(this.box.open(row.prev_secret_enc));
    return out;
  }

  /** @param {string} raw */
  #url(raw) {
    try {
      return this.guard.check(raw).href;
    } catch (err) {
      throw new WebhookError('INVALID_URL', /** @type {Error} */ (err).message);
    }
  }

  /** @param {Record<string, string>|undefined} h */
  static #headers(h) {
    /** @type {Record<string, string>} */
    const out = {};
    for (const [name, value] of Object.entries(h ?? {})) {
      const lower = name.toLowerCase();
      if (!/^x-[a-z0-9-]{1,60}$/.test(lower) || lower.startsWith('x-webhook-')) throw new WebhookError('INVALID_HEADER', `header "${name}" is not allowed; only custom X-* headers can be set`);
      if (typeof value !== 'string' || value.length > 1024 || !/^[\x20-\x7e]*$/.test(value)) throw new WebhookError('INVALID_HEADER', `header "${name}" must be printable ASCII up to 1024 characters`);
      out[lower] = value;
    }
    if (Object.keys(out).length > SubscriptionService.MAX_HEADERS) throw new WebhookError('INVALID_HEADER', `at most ${SubscriptionService.MAX_HEADERS} headers`);
    return out;
  }
}
