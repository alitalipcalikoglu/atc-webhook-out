import { Ids } from '@atc-web/atc-service-core/ids';
import { EventService } from '../domain/event-service.js';

/** JSON Schemas for the HTTP surface. Semantic checks (URL, patterns, headers) happen in the domain layer. */
export class Schemas {
  static name = { type: 'string', pattern: '^[a-z0-9]+([.\\-_][a-z0-9]+)*$', maxLength: 80 };
  static subId = { type: 'string', pattern: Ids.pattern('sub') };
  static evtId = { type: 'string', pattern: Ids.pattern('evt') };
  static dlvId = { type: 'string', pattern: Ids.pattern('dlv') };
  /** Opaque list cursor (core `Cursor`); its content is checked when it is decoded. */
  static cursor = { type: 'string', minLength: 1, maxLength: 512 };
  static description = { type: 'string', maxLength: 500 };
  static url = { type: 'string', minLength: 8, maxLength: 2048 };
  static events = { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 120 } };
  static headers = { type: 'object', maxProperties: 10, additionalProperties: { type: 'string', maxLength: 1024 }, propertyNames: { maxLength: 64 } };
  static eventType = { type: 'string', minLength: 1, maxLength: 120 };
  static status = { type: 'string', enum: ['active', 'paused', 'disabled'] };
  static deliveryStatus = { type: 'string', enum: ['pending', 'running', 'retrying', 'succeeded', 'failed', 'cancelled'] };
  static limit = { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' };
  static iso = { type: 'string', minLength: 20, maxLength: 40 };
  static retry = { type: ['object', 'null'], additionalProperties: false, required: ['maxAttempts'], properties: { maxAttempts: { type: 'integer', minimum: 1, maximum: 50 }, backoffBaseSec: { type: 'integer', minimum: 1, maximum: 604_800 }, backoffCapSec: { type: 'integer', minimum: 1, maximum: 604_800 } } };
  static timeoutMs = { type: ['integer', 'null'], minimum: 1000, maximum: 120_000 };
  static filter = { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['path', 'op'], properties: { path: { type: 'string', minLength: 1, maxLength: 200 }, op: { type: 'string', enum: ['eq', 'neq', 'in', 'exists'] }, value: {} } } };
  static maxPerSecond = { type: 'integer', minimum: 0, maximum: 10_000 };
  static auth = {
    type: ['object', 'null'], additionalProperties: false, required: ['type'],
    properties: {
      type: { type: 'string', enum: ['oauth2', 'bearer', 'basic'] },
      tokenUrl: { type: 'string', minLength: 8, maxLength: 2048 }, clientId: { type: 'string', minLength: 1, maxLength: 200 }, clientSecret: { type: 'string', minLength: 1, maxLength: 1000 }, scope: { type: 'string', maxLength: 500 },
      token: { type: 'string', minLength: 1, maxLength: 4096 },
      username: { type: 'string', minLength: 1, maxLength: 200 }, password: { type: 'string', maxLength: 1000 },
    },
  };
  static policies = { retry: Schemas.retry, timeoutMs: Schemas.timeoutMs, filter: Schemas.filter, maxPerSecond: Schemas.maxPerSecond, auth: Schemas.auth };

  /** Events one replay or bulk redelivery call may scan. */
  static scanLimit = { type: 'integer', minimum: 1, maximum: EventService.SCAN_MAX_LIMIT };

  /**
   * @param {string[]} required
   * @param {Record<string, object>} properties
   */
  static body(required, properties) {
    return { type: 'object', additionalProperties: false, required, properties };
  }

  static createSubscription = Schemas.body(['name', 'url', 'events'], { name: Schemas.name, url: Schemas.url, events: Schemas.events, description: Schemas.description, headers: Schemas.headers, enabled: { type: 'boolean' }, ordered: { type: 'boolean' }, ...Schemas.policies });
  static patchSubscription = { type: 'object', additionalProperties: false, minProperties: 1, properties: { name: Schemas.name, url: Schemas.url, events: Schemas.events, description: Schemas.description, headers: Schemas.headers, enabled: { type: 'boolean' }, ordered: { type: 'boolean' }, ...Schemas.policies } };
  static replay = Schemas.body(['from'], { from: Schemas.iso, to: Schemas.iso, limit: Schemas.scanLimit, cursor: Schemas.cursor });
  static redeliver = Schemas.body(['since'], { since: Schemas.iso, until: Schemas.iso, types: { type: 'array', minItems: 1, maxItems: 50, items: Schemas.eventType }, limit: Schemas.scanLimit, cursor: Schemas.cursor });
  static publish = Schemas.body(['type'], { type: Schemas.eventType, data: {} });

  static subParams = { type: 'object', properties: { id: Schemas.subId }, required: ['id'] };
  static evtParams = { type: 'object', properties: { id: Schemas.evtId }, required: ['id'] };
  static idParams = { type: 'object', properties: { id: Schemas.dlvId }, required: ['id'] };

  static subscriptionsQuery = { type: 'object', additionalProperties: false, properties: { q: { type: 'string', minLength: 1, maxLength: 120 }, status: Schemas.status, event: { type: 'string', minLength: 1, maxLength: 120 }, limit: Schemas.limit, cursor: Schemas.cursor } };
  static eventsQuery = { type: 'object', additionalProperties: false, properties: { type: Schemas.eventType, limit: Schemas.limit, cursor: Schemas.cursor } };
  static deliveriesQuery = { type: 'object', additionalProperties: false, properties: { status: Schemas.deliveryStatus, subscription: Schemas.subId, event: Schemas.evtId, limit: Schemas.limit, cursor: Schemas.cursor } };
}
