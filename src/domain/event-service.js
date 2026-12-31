import { isDeepStrictEqual } from 'node:util';
import { Ids } from '@atc-web/atc-service-core/ids';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { WebhookError } from './errors.js';
import { EventMatch } from './event-match.js';
import { FilterMatch } from './filter-match.js';
import { SubscriptionService } from './subscription-service.js';

/** @typedef {import('../types.js').EventRow} EventRow */
/** @typedef {import('../types.js').DeliveryRow} DeliveryRow */
/** @typedef {import('../types.js').SubscriptionRow} SubscriptionRow */

/**
 * Publishing and fan-out: one event becomes one delivery per matching subscription, in the same
 * transaction, so a publish that returns 202 is already queued for everyone. Also test events,
 * replays and redeliveries.
 */
export class EventService {
  static TEST_TYPE = 'webhook.test';
  /** Events one replay or bulk redelivery call scans: each call is one write transaction, so this bounds how long it blocks publishing. */
  static SCAN_DEFAULT_LIMIT = 200;
  static SCAN_MAX_LIMIT = 1_000;
  /** Statuses that make another delivery of the same event to the same subscription pointless. */
  static SETTLED_OR_ACTIVE = new Set(['pending', 'running', 'retrying', 'succeeded']);

  /**
   * @param {object} deps
   * @param {import('../db.js').Database} deps.db
   * @param {import('../store/event-store.js').EventStore} deps.events
   * @param {import('../store/delivery-store.js').DeliveryStore} deps.deliveries
   * @param {import('../store/subscription-store.js').SubscriptionStore} deps.subscriptions
   * @param {{ maxEventBytes: number, retryScheduleSec: number[], maxBackoffCapSec: number }} deps.options
   * @param {() => number} [deps.now]
   */
  constructor({ db, events, deliveries, subscriptions, options, now = Date.now }) {
    this.db = db;
    this.events = events;
    this.deliveries = deliveries;
    this.subscriptions = subscriptions;
    this.options = options;
    this.now = now;
  }

  get maxAttempts() {
    return this.options.retryScheduleSec.length + 1;
  }

  /** Attempts a delivery to this subscription gets: its own policy, else the server schedule. @param {SubscriptionRow} sub */
  maxAttemptsFor(sub) {
    return SubscriptionService.retryOf(sub)?.maxAttempts ?? this.maxAttempts;
  }

  /**
   * Whether this subscription wants the event: type pattern first, then every payload filter rule.
   * @param {SubscriptionRow} sub @param {EventRow} event
   */
  static wants(sub, event) {
    if (!EventMatch.any(JSON.parse(sub.events), event.type)) return false;
    const rules = SubscriptionService.filterOf(sub);
    return rules.length === 0 || FilterMatch.matches(rules, JSON.parse(event.data));
  }

  /**
   * Publish one event. With an idempotency key, a repeat from the same source returns the
   * original event and queues nothing new; the same key with another type or other data is refused,
   * never answered as delivered.
   * @param {{ type: string, data: unknown, idempotencyKey?: string }} input
   * @param {string} source
   * @returns {{ event: EventRow, deliveries: DeliveryRow[], duplicate: boolean }}
   */
  publish(input, source) {
    const type = EventMatch.assertType(input.type);
    const data = JSON.stringify(input.data ?? null);
    const bytes = Buffer.byteLength(data);
    if (bytes > this.options.maxEventBytes) throw new WebhookError('EVENT_TOO_LARGE', `event data is ${bytes} bytes, limit ${this.options.maxEventBytes}`);
    return this.db.transaction(() => {
      if (input.idempotencyKey) {
        const existing = this.events.byIdempotencyKey(source, input.idempotencyKey);
        if (existing) return this.#repeat(existing, type, data);
      }
      const now = this.now();
      let event;
      try {
        event = this.events.insert({ id: EventService.newId(), type, data, idem_key: input.idempotencyKey ?? null, source, only_subscription: null, created_at: now });
      } catch (err) {
        // Belt and braces: the check-then-insert above already can't race across connections (this
        // whole method runs inside one BEGIN IMMEDIATE transaction, so a concurrent publish with
        // the same key blocks until this one commits, then sees the row on its own check). This
        // only fires if that invariant is ever broken elsewhere — return the existing event instead
        // of a raw constraint error surfacing as 500.
        if (input.idempotencyKey && EventService.#isUniqueViolation(err)) {
          const existing = this.events.byIdempotencyKey(source, input.idempotencyKey);
          if (existing) return this.#repeat(existing, type, data);
        }
        throw err;
      }
      const targets = this.subscriptions.active().filter((s) => EventService.wants(s, event));
      return { event, deliveries: targets.map((s) => this.#queue(event, s, now)), duplicate: false };
    });
  }

  /** The answer to a known idempotency key. @param {EventRow} event @param {string} type @param {string} data JSON */
  #repeat(event, type, data) {
    if (event.type !== type || (event.data !== data && !isDeepStrictEqual(JSON.parse(event.data), JSON.parse(data)))) {
      throw new WebhookError('IDEMPOTENCY_MISMATCH', 'this Idempotency-Key was used for a different event');
    }
    return { event, deliveries: this.deliveries.forEvent(event.id), duplicate: true };
  }

  /**
   * A synthetic `webhook.test` event delivered to one subscription only, whatever its patterns
   * or status (a paused subscription still gets it queued; it goes out once resumed).
   * @param {string} subscriptionId
   * @param {string} source
   */
  test(subscriptionId, source) {
    const sub = this.subscriptions.require(subscriptionId);
    return this.db.transaction(() => {
      const now = this.now();
      const event = this.events.insert({ id: EventService.newId(), type: EventService.TEST_TYPE, data: JSON.stringify({ subscription: sub.id, name: sub.name, at: new Date(now).toISOString() }), idem_key: null, source, only_subscription: sub.id, created_at: now });
      return { event, delivery: this.#queue(event, sub, now) };
    });
  }

  /**
   * Queue every matching event of a time window again for one subscription: after downtime on
   * the receiver's side, or after a subscription was created late. Existing deliveries are not
   * touched; the receiver sees repeated event ids and must de-duplicate. Paged like
   * {@link redeliverBulk}. The cursor also carries the end of the window, so a walk that left `to`
   * out keeps the end of its first call instead of running after events published meanwhile, which
   * the subscription already received.
   * @param {string} subscriptionId
   * @param {{ from: number, to?: number, limit?: number, cursor?: string }} q  `to` defaults to now.
   */
  replay(subscriptionId, { from, to, limit = EventService.SCAN_DEFAULT_LIMIT, cursor }) {
    const sub = this.subscriptions.require(subscriptionId);
    const after = cursor === undefined ? null : Cursor.decode(cursor, EventService.isReplayCursor);
    const end = to ?? after?.to ?? this.now();
    if (end <= from) throw new WebhookError('INVALID_RANGE', 'to must be after from');
    return this.db.transaction(() => {
      const now = this.now();
      const batch = this.events.range(from, end, limit, after?.seq ?? 0);
      let queued = 0;
      for (const e of batch) if (EventService.wants(sub, e)) { this.#queue(e, sub, now); queued++; }
      return { scanned: batch.length, queued, nextCursor: batch.length < limit ? null : Cursor.encode({ seq: batch[batch.length - 1].seq, to: end }) };
    });
  }

  /**
   * Bulk redelivery: one new delivery for every event of a window that this subscription wants and
   * that it has not received and is not about to (no `succeeded`, `pending`, `running` or `retrying`
   * delivery for the pair). Failed and cancelled deliveries, and events the subscription never got
   * (created late, or filtered out at the time), are what it catches. Idempotent per (subscription,
   * event): a second call over the same window queues nothing, because the first call's deliveries
   * are now pending. Paged by event `seq`: at most `limit` events are scanned per call and
   * `nextCursor` says where to continue, `null` once the window is exhausted.
   * @param {string} subscriptionId
   * @param {{ since: number, until?: number, types?: string[], limit?: number, cursor?: string }} q `cursor`: the opaque
   *   `nextCursor` of the previous call (core `Cursor`, `{ seq }`); absent on the first call.
   */
  redeliverBulk(subscriptionId, { since, until = this.now(), types, limit = EventService.SCAN_DEFAULT_LIMIT, cursor }) {
    const sub = this.subscriptions.require(subscriptionId);
    if (until <= since) throw new WebhookError('INVALID_RANGE', 'until must be after since');
    const wanted = types === undefined ? null : new Set(types.map((t) => EventMatch.assertType(t)));
    const afterSeq = cursor === undefined ? 0 : Cursor.decode(cursor, EventService.isSeqCursor).seq;
    return this.db.transaction(() => {
      const now = this.now();
      const batch = this.events.range(since, until, limit, afterSeq);
      let queued = 0;
      let skipped = 0;
      for (const e of batch) {
        if ((wanted !== null && !wanted.has(e.type)) || !EventService.wants(sub, e)) continue;
        if (this.deliveries.statesFor(sub.id, e.id).some((s) => EventService.SETTLED_OR_ACTIVE.has(s))) { skipped++; continue; }
        this.#queue(e, sub, now);
        queued++;
      }
      return { scanned: batch.length, queued, skipped, nextCursor: batch.length < limit ? null : Cursor.encode({ seq: batch[batch.length - 1].seq }) };
    });
  }

  /**
   * Shape of the event-ordered opaque cursors (event list, bulk redeliver): `{ seq }` of the last event seen.
   * @param {Record<string, unknown>} p
   * @returns {p is { seq: number }}
   */
  static isSeqCursor(p) {
    return Number.isSafeInteger(p.seq) && /** @type {number} */ (p.seq) > 0;
  }

  /**
   * Shape of the replay cursor: the last event seen and the end of the window.
   * @param {Record<string, unknown>} p
   * @returns {p is { seq: number, to: number }}
   */
  static isReplayCursor(p) {
    return EventService.isSeqCursor(p) && Number.isSafeInteger(/** @type {Record<string, unknown>} */ (p).to);
  }

  /**
   * A fresh delivery of the same event to the same subscriber, e.g. after fixing the receiver.
   * @param {number} deliveryId
   */
  redeliver(deliveryId) {
    const d = this.delivery(deliveryId);
    const sub = this.subscriptions.require(d.subscription_id);
    const event = this.events.require(d.event_id);
    return this.#queue(event, sub, this.now());
  }

  /** @param {number} id */
  delivery(id) {
    const row = this.deliveries.get(id);
    if (!row) throw new WebhookError('DELIVERY_NOT_FOUND', `delivery ${id} not found`);
    return row;
  }

  /**
   * Cancel a queued or retrying delivery. A running attempt cannot be interrupted.
   * @param {number} id
   */
  cancel(id) {
    const row = this.delivery(id);
    if (!this.deliveries.cancel(id, 'cancelled by operator', this.now())) throw new WebhookError('DELIVERY_NOT_CANCELLABLE', `delivery ${id} is ${row.status}; only pending and retrying deliveries can be cancelled`);
    return /** @type {DeliveryRow} */ (this.deliveries.get(id));
  }

  /**
   * Delay before the retry that follows attempt number `attempt` (1-based), or null when the
   * schedule is exhausted: the subscription's own exponential policy when it has one, else the
   * server's `RETRY_SCHEDULE_SEC`. A receiver that named a time to come back (`Retry-After`) is not
   * called before it, up to `MAX_BACKOFF_CAP_SEC`; it never shortens the delay.
   * @param {number} attempt
   * @param {SubscriptionRow} [sub]
   * @param {number} [retryAfterMs]
   */
  retryDelayMs(attempt, sub, retryAfterMs = 0) {
    const own = sub ? SubscriptionService.retryOf(sub) : null;
    const sec = own
      ? (attempt >= own.maxAttempts ? undefined : Math.min(own.backoffBaseSec * 2 ** (attempt - 1), own.backoffCapSec))
      : this.options.retryScheduleSec[attempt - 1];
    return sec === undefined ? null : Math.max(sec * 1000, Math.min(retryAfterMs, this.options.maxBackoffCapSec * 1000));
  }

  /**
   * @param {EventRow} event
   * @param {SubscriptionRow} sub
   * @param {number} now
   */
  #queue(event, sub, now) {
    return this.deliveries.insert({ eventId: event.id, subscriptionId: sub.id, maxAttempts: this.maxAttemptsFor(sub), nextAttemptAt: now }, now);
  }

  static newId() {
    return Ids.create('evt');
  }

  /** @param {unknown} err */
  static #isUniqueViolation(err) {
    return /** @type {{ code?: string, message?: string }} */ (err).code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/.test(/** @type {{ message?: string }} */ (err).message ?? '');
  }
}
