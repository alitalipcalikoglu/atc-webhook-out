import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTarget, parseTrustedProxies } from '@atc-web/atc-service-core/config';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  /** Room in a request body for what surrounds the event's `data`. */
  static MAX_ENVELOPE_BYTES = 4_096;
  static MIN_SECRET_LENGTH = 32;
  static ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

  // Stage 6.2: single source of truth for the two shutdown-timer margins, so `application.js`
  // never re-derives this arithmetic by hand (that duplication is exactly how notify's Stage 6.1
  // forceExitMs bug happened). `externalCallCeilingMs < drainMs < forceExitMs` holds unconditionally
  // for any valid DELIVERY_TIMEOUT_MS — the margins are fixed, not operator-configurable — so there
  // is no invalid combination for config validation to reject here; `test/config.test.js` locks the
  // ordering in instead.
  static DRAIN_MARGIN_MS = 5_000;
  static FORCE_EXIT_MARGIN_MS = 10_000;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustedProxies = v.trustedProxies;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.secretsKey = v.secretsKey;
    this.targetAllowHttp = v.targetAllowHttp;
    this.targetAllowPrivate = v.targetAllowPrivate;
    this.targetAllowedHosts = v.targetAllowedHosts;
    this.retryScheduleSec = v.retryScheduleSec;
    this.deliveryTimeoutMs = v.deliveryTimeoutMs;
    this.workerConcurrency = v.workerConcurrency;
    this.subscriptionConcurrencyMax = v.subscriptionConcurrencyMax;
    this.pollMs = v.pollMs;
    this.disableAfterFailures = v.disableAfterFailures;
    this.subscriptionSeeds = Object.freeze(v.subscriptionSeeds.map((x) => Object.freeze({ ...x, events: Object.freeze([...x.events]) })));
    this.eventRetentionDays = v.eventRetentionDays;
    this.maxEventBytes = v.maxEventBytes;
    this.prevSecretGraceHours = v.prevSecretGraceHours;
    this.rateLimitMax = v.rateLimitMax;
    this.leaseMs = v.leaseMs;
    this.heartbeatMs = v.heartbeatMs;
    this.maxDeliveryTimeoutMs = v.maxDeliveryTimeoutMs;
    this.maxRetryAttempts = v.maxRetryAttempts;
    this.maxBackoffCapSec = v.maxBackoffCapSec;
    Object.freeze(this);
  }

  /**
   * The worst-case duration of one external call this process makes — what shutdown timers are
   * sized against. A subscription may raise its own `timeoutMs` up to `MAX_DELIVERY_TIMEOUT_MS`; an
   * OAuth token request runs inside the same budget (see `Worker#execute`), never on top of it.
   */
  get externalCallCeilingMs() { return this.maxDeliveryTimeoutMs; }

  /** Bound on `Worker#stop()`'s own wait for in-flight deliveries. */
  get drainMs() { return this.externalCallCeilingMs + Config.DRAIN_MARGIN_MS; }

  /** Process-wide force-exit backstop; strictly greater than {@link drainMs} plus the audit drain budget (`AUDIT_DRAIN_MS`). */
  get forceExitMs() { return this.externalCallCeilingMs + this.auditDrainMs + Config.FORCE_EXIT_MARGIN_MS; }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);

    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    const secretsKeyHex = r.required('SECRETS_KEY');
    if (!/^[0-9a-fA-F]{64}$/.test(secretsKeyHex)) throw new ConfigError('SECRETS_KEY must be 64 hex characters (32 bytes); generate with: openssl rand -hex 32');

    const target = parseTarget(r);

    const retryScheduleSec = Config.#parseSchedule(r.optional('RETRY_SCHEDULE_SEC') || '60,300,1800,7200,21600,86400');

    // Stage 6: lease ownership. heartbeatMs must stay well under leaseMs — see ratelimit/scheduler's
    // identical validation for the reasoning (a single missed heartbeat must not itself be enough
    // to lose the lease).
    const deliveryTimeoutMs = r.integer('DELIVERY_TIMEOUT_MS', 15_000, { min: 1_000, max: 120_000 });
    // The per-subscription ceiling defaults to the server timeout, so shutdown budgets only grow when an
    // operator raises it on purpose; 120 000 stays the hard cap the ecosystem file is sized for.
    const maxDeliveryTimeoutMs = r.integer('MAX_DELIVERY_TIMEOUT_MS', deliveryTimeoutMs, { min: 1_000, max: 120_000 });
    if (maxDeliveryTimeoutMs < deliveryTimeoutMs) throw new ConfigError('MAX_DELIVERY_TIMEOUT_MS must be >= DELIVERY_TIMEOUT_MS');

    const leaseMs = r.integer('LEASE_MS', 30_000, { min: 2_000, max: 300_000 });
    const heartbeatMs = r.integer('HEARTBEAT_MS', 10_000, { min: 250 });
    if (heartbeatMs >= leaseMs) throw new ConfigError('HEARTBEAT_MS must be less than LEASE_MS');

    const bodyLimit = r.integer('BODY_LIMIT', 131_072, { min: 1_024 });
    const maxEventBytes = r.integer('MAX_EVENT_BYTES', 65_536, { min: 256 });
    if (bodyLimit < maxEventBytes + Config.MAX_ENVELOPE_BYTES) throw new ConfigError(`BODY_LIMIT must be at least MAX_EVENT_BYTES + ${Config.MAX_ENVELOPE_BYTES}, or an event of the largest size is refused before it is read`);

    return new Config({
      port: r.port('PORT', 3009),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustedProxies: parseTrustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      bodyLimit,
      dbPath: r.optional('DB_PATH') || './data/webhook-out.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys: Config.#parseApiKeys(r.required('WEBHOOK_API_KEYS')),
      secretsKey: Buffer.from(secretsKeyHex, 'hex'),
      targetAllowHttp: target.allowHttp,
      targetAllowPrivate: target.allowPrivate,
      targetAllowedHosts: target.allowedHosts,
      retryScheduleSec,
      deliveryTimeoutMs,
      maxDeliveryTimeoutMs,
      maxRetryAttempts: r.integer('MAX_RETRY_ATTEMPTS', 20, { min: 1, max: 50 }),
      maxBackoffCapSec: r.integer('MAX_BACKOFF_CAP_SEC', 86_400, { min: 1, max: 604_800 }),
      workerConcurrency: r.integer('WORKER_CONCURRENCY', 16, { min: 1, max: 128 }),
      // Stage 10: bounds how many of one unordered subscription's deliveries may run at once, so
      // one noisy/slow subscription can't consume the whole worker's concurrency. An ordered
      // subscription's effective cap is always 1 regardless of this value (see DeliveryStore#claim).
      subscriptionConcurrencyMax: r.integer('SUBSCRIPTION_CONCURRENCY_MAX', 4, { min: 1 }),
      pollMs: r.integer('POLL_MS', 1_000, { min: 100, max: 60_000 }),
      disableAfterFailures: r.integer('DISABLE_AFTER_FAILURES', 10, { min: 1 }),
      subscriptionSeeds: Config.#parseSeeds(r.optional('SUBSCRIPTION_SEEDS')),
      eventRetentionDays: r.integer('EVENT_RETENTION_DAYS', 30, { min: 1 }),
      maxEventBytes,
      prevSecretGraceHours: r.integer('PREV_SECRET_GRACE_HOURS', 24, { min: 0, max: 720 }),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 1_200, { min: 1 }),
      leaseMs,
      heartbeatMs,
    });
  }

  /**
   * Parse `id:secret[:role]`. Role defaults to `readwrite`; `publish` may only post events.
   * @param {string} raw
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw) {
    return parseApiKeys(raw, 'WEBHOOK_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES, 'publish'], minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role }) => ({ id, secret, role: /** @type {KeyRole} */ (role) }));
  }

  /**
   * `name|url|event+event|secret`, comma separated: subscriptions created at start when missing, with
   * a signing secret the receiver already knows (the platform's own alert hub). Existing
   * subscriptions are never touched.
   * @param {string} raw @returns {{ name: string, url: string, events: string[], secret: string }[]}
   */
  static #parseSeeds(raw) {
    /** @type {{ name: string, url: string, events: string[], secret: string }[]} */
    const out = [];
    for (const entry of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const [name, url, events, secret, ...rest] = entry.split('|');
      if (rest.length || !name || !url || !events || !secret) throw new ConfigError(`SUBSCRIPTION_SEEDS entry "${entry.slice(0, 40)}…" must be name|url|event+event|secret`);
      if (!/^[a-z0-9]+([.\-_][a-z0-9]+)*$/.test(name)) throw new ConfigError(`SUBSCRIPTION_SEEDS name "${name}" is not a valid subscription name`);
      if (!/^https?:\/\/[^\s]+$/.test(url)) throw new ConfigError(`SUBSCRIPTION_SEEDS "${name}": url must be absolute http(s)`);
      if (secret.length < 32) throw new ConfigError(`SUBSCRIPTION_SEEDS "${name}": secret must be at least 32 characters`);
      if (out.some((x) => x.name === name)) throw new ConfigError(`SUBSCRIPTION_SEEDS lists "${name}" twice`);
      out.push({ name, url, events: events.split('+').filter(Boolean), secret });
    }
    return out;
  }

  /**
   * Comma-separated delays in seconds before retry 1, 2, 3, …; must not decrease.
   * @param {string} raw
   */
  static #parseSchedule(raw) {
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
      if (!/^\d+$/.test(s)) throw new ConfigError(`RETRY_SCHEDULE_SEC entry "${s}" must be an integer`);
      return Number(s);
    });
    if (list.length > 50) throw new ConfigError('RETRY_SCHEDULE_SEC may list at most 50 delays');
    for (let i = 0; i < list.length; i++) {
      if (list[i] < 1) throw new ConfigError('RETRY_SCHEDULE_SEC delays must be >= 1');
      if (i > 0 && list[i] < list[i - 1]) throw new ConfigError('RETRY_SCHEDULE_SEC delays must not decrease');
    }
    return list;
  }
}
