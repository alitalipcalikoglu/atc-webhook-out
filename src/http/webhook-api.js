import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, jsonParser, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { EventService } from '../domain/event-service.js';
import { WebhookError } from '../domain/errors.js';
import { DeliveryStore } from '../store/delivery-store.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */

/**
 * HTTP surface: subscriptions and deliveries (write/read roles), publishing (publish role).
 *
 * `worker` is `null` in the API-only role (Stage 6, `src/api-main.js`) — see `atc-scheduler`'s
 * `http/scheduler-api.js` module doc for the identical reasoning (`presence`/`runningCount()`
 * fallback, `sinceStart` reported `null` rather than a misleading zero).
 */
export class WebhookApi {
  static READY_CACHE_MS = 10_000;
  static STATS_WINDOW_MS = 86_400_000;
  /** A worker_heartbeat row older than this many worker heartbeat intervals is considered dead. */
  static PRESENCE_STALE_FACTOR = 4;

  /**
   * Audit meta for a subscription patch. Custom headers may hold credentials, so only their names
   * are kept; a receiver credential is reduced to its kind.
   * @param {Record<string, any>} patch
   */
  static auditPatch(patch) {
    if (!patch) return patch;
    const out = { ...patch };
    if (patch.headers) out.headers = Object.keys(patch.headers);
    if (patch.auth) out.auth = { type: patch.auth.type };
    return out;
  }

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {import('../domain/subscription-service.js').SubscriptionService} deps.subscriptionService
   * @param {import('../domain/event-service.js').EventService} deps.eventService
   * @param {import('../store/subscription-store.js').SubscriptionStore} deps.subscriptions
   * @param {import('../store/event-store.js').EventStore} deps.events
   * @param {import('../store/delivery-store.js').DeliveryStore} deps.deliveries
   * @param {import('../store/heartbeat-store.js').HeartbeatStore} deps.presence
   * @param {import('../worker.js').Worker|null} deps.worker
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {() => number} [deps.now]
   */
  constructor({ config, audit, subscriptionService, eventService, subscriptions, events, deliveries, presence, worker, db, version, logger, now = Date.now }) {
    this.config = config;
    this.audit = audit;
    this.subs = subscriptionService;
    this.evs = eventService;
    this.subscriptions = subscriptions;
    this.events = events;
    this.deliveries = deliveries;
    this.presence = presence;
    this.worker = worker;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.now = now;
    this.auth = new ApiKeyAuth(config.apiKeys);
  }

  /** `'running'`/`'stopped'`, from the in-process `Worker` when there is one, else from `worker_heartbeat`. @param {number} [now] */
  workerStatus(now = Date.now()) {
    if (this.worker) return this.worker.running ? 'running' : 'stopped';
    const seenAt = this.presence.latest();
    return seenAt !== null && now - seenAt < this.config.heartbeatMs * WebhookApi.PRESENCE_STALE_FACTOR ? 'running' : 'stopped';
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel }),
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    // Action endpoints (rotate, test, redeliver, cancel) take no body; clients that always send a JSON content type must not get a parse error.
    jsonParser(app);
    app.setErrorHandler(createErrorHandler(WebhookError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: WebhookApi.READY_CACHE_MS, extra: () => ({ worker: this.workerStatus() }) });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-webhook-out',
      version: this.version,
      capabilities: ['replay', 'rotate', 'test-delivery', 'redeliver', 'bulk-redeliver', 'per-subscription-retry', 'payload-filter', 'rate-limit', 'receiver-auth'],
      schemaVersion: this.db.schemaVersion,
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    // Role checks run before body validation so a wrong role gets 403, not a schema error.
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const publish = { preValidation: ApiKeyAuth.require('publish') };
    const pid = (/** @type {FastifyRequest} */ r) => /** @type {{ id: string }} */ (r.params).id;
    const nid = (/** @type {FastifyRequest} */ r) => {
      const internal = this.deliveries.idOf(pid(r));
      if (internal === undefined) throw new WebhookError('DELIVERY_NOT_FOUND', `delivery ${pid(r)} not found`);
      return internal;
    };
    const query = (/** @type {FastifyRequest} */ r) => /** @type {Record<string, string|undefined>} */ (r.query);
    const actor = (/** @type {FastifyRequest} */ r) => r.apiKey.id;
    const parseIso = (/** @type {string|undefined} */ s, /** @type {string} */ field) => {
      if (s === undefined) return undefined;
      const t = Date.parse(s);
      if (Number.isNaN(t)) throw new WebhookError('INVALID_RANGE', `${field} must be an ISO 8601 date-time`);
      return t;
    };
    const subView = (/** @type {import('../types.js').SubscriptionRow} */ row) => Views.subscription(row, this.subs.authSummary(row));

    // ---- subscriptions
    api.post('/subscriptions', { config: { audit: AuditClient.route('atc-webhook-out.subscription.create', (_r, b) => ({ type: 'subscription', id: b.subscription.id })) }, ...write, schema: { body: Schemas.createSubscription } }, async (request, reply) => {
      const { row, secret } = this.subs.create(/** @type {any} */ (request.body), actor(request));
      reply.header('location', `/v1/subscriptions/${row.id}`);
      return reply.code(201).send({ subscription: subView(row), secret });
    });
    api.get('/subscriptions', { ...read, schema: { querystring: Schemas.subscriptionsQuery } }, async (request) => {
      const q = query(request);
      const { items, nextCursor } = this.subs.list({ q: q.q, status: q.status, event: q.event }, { limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      return { items: items.map(subView), nextCursor };
    });
    api.get('/subscriptions/:id', { ...read, schema: { params: Schemas.subParams } }, async (request) => ({ subscription: subView(this.subs.get(pid(request))) }));
    api.patch('/subscriptions/:id', { config: { audit: AuditClient.route('atc-webhook-out.subscription.update', (r) => ({ type: 'subscription', id: /** @type {any} */ (r.params).id }), (r, b) => ({ patch: WebhookApi.auditPatch(/** @type {any} */ (r.body)), ...(b?.authDropped ? { authDropped: true } : {}), ...(b?.headersDropped?.length ? { headersDropped: b.headersDropped } : {}) })) }, ...write, schema: { params: Schemas.subParams, body: Schemas.patchSubscription } }, async (request) => {
      const { row, authDropped, headersDropped } = this.subs.patch(pid(request), /** @type {any} */ (request.body));
      return { subscription: subView(row), authDropped, headersDropped };
    });
    api.delete('/subscriptions/:id', { config: { audit: AuditClient.route('atc-webhook-out.subscription.delete', (r) => ({ type: 'subscription', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.subParams } }, async (request, reply) => {
      this.subs.remove(pid(request));
      return reply.code(204).send();
    });
    api.post('/subscriptions/:id/rotate', { config: { audit: AuditClient.route('atc-webhook-out.subscription.rotate', (r) => ({ type: 'subscription', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.subParams } }, async (request) => {
      const { row, secret, previousValidUntil } = this.subs.rotate(pid(request));
      return { subscription: subView(row), secret, previousValidUntil };
    });
    api.post('/subscriptions/:id/test', { config: { idempotent: true, audit: AuditClient.route('atc-webhook-out.subscription.test', (r) => ({ type: 'subscription', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.subParams } }, async (request, reply) => {
      const { event, delivery } = this.evs.test(pid(request), actor(request));
      return reply.code(202).send({ event: Views.event(event), delivery: Views.delivery(delivery) });
    });
    api.post('/subscriptions/:id/replay', { config: { idempotent: true, audit: AuditClient.route('atc-webhook-out.subscription.replay', (r) => ({ type: 'subscription', id: /** @type {any} */ (r.params).id }), (r, b) => ({ ...(/** @type {object} */ (r.body ?? {})), queued: b?.queued })) }, ...write, schema: { params: Schemas.subParams, body: Schemas.replay } }, async (request, reply) => {
      const b = /** @type {{ from: string, to?: string, limit?: number, cursor?: string }} */ (request.body);
      const out = this.evs.replay(pid(request), { from: /** @type {number} */ (parseIso(b.from, 'from')), to: parseIso(b.to, 'to'), limit: b.limit, cursor: b.cursor });
      return reply.code(202).send(out);
    });
    api.post('/subscriptions/:id/redeliver', { config: { idempotent: true, audit: AuditClient.route('atc-webhook-out.subscription.redeliver', (r) => ({ type: 'subscription', id: /** @type {any} */ (r.params).id }), (r, b) => ({ ...(/** @type {object} */ (r.body ?? {})), queued: b?.queued, skipped: b?.skipped })) }, ...write, schema: { params: Schemas.subParams, body: Schemas.redeliver } }, async (request, reply) => {
      const b = /** @type {{ since: string, until?: string, types?: string[], limit?: number, cursor?: string }} */ (request.body);
      const out = this.evs.redeliverBulk(pid(request), { since: /** @type {number} */ (parseIso(b.since, 'since')), until: parseIso(b.until, 'until'), types: b.types, limit: b.limit, cursor: b.cursor });
      return reply.code(202).send(out);
    });
    api.get('/subscriptions/:id/deliveries', { ...read, schema: { params: Schemas.subParams, querystring: Schemas.deliveriesQuery } }, async (request) => {
      this.subs.get(pid(request));
      return this.#deliveries({ ...query(request), subscription: pid(request) });
    });

    // ---- events
    api.post('/events', { ...publish, schema: { body: Schemas.publish } }, async (request, reply) => {
      // The Idempotency-Key header deduplicates events for good (stored on the event), not only for 24 h.
      const header = request.headers['idempotency-key'];
      if (header !== undefined && (typeof header !== 'string' || !/^[A-Za-z0-9._:-]{8,255}$/.test(header))) {
        return reply.code(400).send({ error: { code: 'INVALID_IDEMPOTENCY_KEY', message: 'Idempotency-Key must be 8-255 characters of A-Z a-z 0-9 . _ : -' } });
      }
      const { event, deliveries, duplicate } = this.evs.publish({ .../** @type {any} */ (request.body), idempotencyKey: header }, actor(request));
      if (duplicate) reply.header('idempotent-replayed', 'true');
      return reply.code(duplicate ? 200 : 202).send({ event: Views.event(event), deliveries: deliveries.length, duplicate });
    });
    api.get('/events', { ...read, schema: { querystring: Schemas.eventsQuery } }, async (request) => {
      const q = query(request);
      const limit = q.limit ? Number(q.limit) : 50;
      const beforeSeq = q.cursor ? Cursor.decode(q.cursor, EventService.isSeqCursor).seq : undefined;
      const rows = this.events.list({ type: q.type }, { limit: limit + 1, beforeSeq });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ seq: last.seq }));
      return { items: items.map(Views.event), nextCursor };
    });
    api.get('/events/:id', { ...read, schema: { params: Schemas.evtParams } }, async (request) => {
      const e = this.events.require(pid(request));
      return { event: Views.event(e), deliveries: this.deliveries.forEvent(e.id).map(Views.delivery) };
    });
    api.get('/event-types', read, async () => ({ items: this.events.types().map((t) => ({ ...t, lastAt: Views.iso(t.lastAt) })), nextCursor: null }));

    // ---- deliveries
    api.get('/deliveries', { ...read, schema: { querystring: Schemas.deliveriesQuery } }, async (request) => this.#deliveries(query(request)));
    api.get('/deliveries/:id', { ...read, schema: { params: Schemas.idParams } }, async (request) => ({ delivery: Views.delivery(this.evs.delivery(nid(request))) }));
    api.post('/deliveries/:id/redeliver', { config: { idempotent: true, audit: AuditClient.route('atc-webhook-out.delivery.redeliver', (r) => ({ type: 'delivery', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.idParams } }, async (request, reply) => reply.code(202).send({ delivery: Views.delivery(this.evs.redeliver(nid(request))) }));
    api.post('/deliveries/:id/cancel', { config: { idempotent: true, audit: AuditClient.route('atc-webhook-out.delivery.cancel', (r) => ({ type: 'delivery', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.idParams } }, async (request) => ({ delivery: Views.delivery(this.evs.cancel(nid(request))) }));

    api.get('/stats', read, async () => this.#stats());
  }

  /** @param {Record<string, string|undefined>} q */
  #deliveries(q) {
    const limit = q.limit ? Number(q.limit) : 50;
    const beforeId = q.cursor ? Cursor.decode(q.cursor, WebhookApi.#isDeliveryCursor).id : undefined;
    const rows = this.deliveries.list({ subscriptionId: q.subscription, eventId: q.event, status: /** @type {any} */ (q.status) }, { limit: limit + 1, beforeId });
    const { items, nextCursor } = Page.of(rows, limit, (last) => ({ id: last.id }));
    return { items: items.map(Views.delivery), nextCursor };
  }

  /**
   * Shape of the delivery lists' opaque cursor: `{ id }` of the last delivery on the page.
   * @param {Record<string, unknown>} p
   * @returns {p is { id: number }}
   */
  static #isDeliveryCursor(p) {
    return Number.isSafeInteger(p.id) && /** @type {number} */ (p.id) > 0;
  }

  #stats() {
    const now = this.now();
    const since = now - WebhookApi.STATS_WINDOW_MS;
    const d = this.deliveries.stats(since);
    return {
      subscriptions: this.subscriptions.counts(),
      events: { total: this.events.total(), last24h: this.events.countSince(since) },
      deliveries: { byStatus: d.byStatus, last24h: d.recentByStatus, backlog: { queued: d.backlog.queued, oldestAt: Views.iso(d.backlog.oldestAt) }, avgDurationMs24h: d.recentAvgDurationMs, topFailures24h: d.recentFailures },
      worker: this.worker
        ? { running: this.worker.running, inFlight: this.worker.inFlight.size, concurrency: this.config.workerConcurrency, sinceStart: { ...this.worker.counters } }
        : { running: this.workerStatus(now) === 'running', inFlight: this.deliveries.runningCount(), concurrency: this.config.workerConcurrency, sinceStart: null },
    };
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const s = this.subscriptions.counts();
      const d = this.deliveries.stats(Date.now() - WebhookApi.STATS_WINDOW_MS);
      // Process-local since-start counters: zero (not omitted) from an API-only process — honest,
      // since this process itself never finished a delivery, rather than a gap a scraper has to explain.
      const c = this.worker?.counters ?? { succeeded: 0, failed: 0, retried: 0, disabled: 0, throttled: 0 };
      const inFlight = this.worker ? this.worker.inFlight.size : this.deliveries.runningCount();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP webhook_subscriptions Subscriptions by status.',
        '# TYPE webhook_subscriptions gauge',
        `webhook_subscriptions{status="active"} ${s.active}`,
        `webhook_subscriptions{status="paused"} ${s.paused}`,
        `webhook_subscriptions{status="disabled"} ${s.disabled}`,
        '# HELP webhook_events_total Stored events.',
        '# TYPE webhook_events_total gauge',
        `webhook_events_total ${this.events.total()}`,
        '# HELP webhook_deliveries Stored deliveries by status.',
        '# TYPE webhook_deliveries gauge',
        ...DeliveryStore.STATUSES.map((st) => `webhook_deliveries{status="${st}"} ${d.byStatus[st]}`),
        '# HELP webhook_deliveries_finished_total Delivery outcomes since process start.',
        '# TYPE webhook_deliveries_finished_total counter',
        `webhook_deliveries_finished_total{status="succeeded"} ${c.succeeded}`,
        `webhook_deliveries_finished_total{status="failed"} ${c.failed}`,
        '# HELP webhook_attempts_retried_total Attempts that failed and were rescheduled since process start.',
        '# TYPE webhook_attempts_retried_total counter',
        `webhook_attempts_retried_total ${c.retried}`,
        '# HELP webhook_subscriptions_disabled_total Subscriptions disabled for consecutive failures since process start.',
        '# TYPE webhook_subscriptions_disabled_total counter',
        `webhook_subscriptions_disabled_total ${c.disabled}`,
        '# HELP webhook_out_throttled_total Due deliveries left queued by a pass because their subscription\'s maxPerSecond was spent (a delivery counts once per pass it waits), since process start.',
        '# TYPE webhook_out_throttled_total counter',
        `webhook_out_throttled_total ${c.throttled}`,
        '# HELP webhook_backlog Queued and retrying deliveries.',
        '# TYPE webhook_backlog gauge',
        `webhook_backlog ${d.backlog.queued}`,
        '# HELP webhook_oldest_queued_age_seconds Age of the oldest queued delivery, 0 when none.',
        '# TYPE webhook_oldest_queued_age_seconds gauge',
        `webhook_oldest_queued_age_seconds ${d.backlog.oldestAt === null ? 0 : ((Date.now() - d.backlog.oldestAt) / 1000).toFixed(0)}`,
        '# HELP webhook_in_flight Calls currently executing (durable, from the deliveries table, when this process has no worker of its own).',
        '# TYPE webhook_in_flight gauge',
        `webhook_in_flight ${inFlight}`,
        '# HELP webhook_worker_up 1 if a worker process is currently alive (this process itself, or another one reporting through worker_heartbeat), else 0.',
        '# TYPE webhook_worker_up gauge',
        `webhook_worker_up ${this.workerStatus() === 'running' ? 1 : 0}`,
        ...AuditMetrics.lines(this.audit),
        '# HELP webhook_process_uptime_seconds Process uptime.',
        '# TYPE webhook_process_uptime_seconds gauge',
        `webhook_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
