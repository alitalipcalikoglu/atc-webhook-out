import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { WebhookError } from '../domain/errors.js';

/** @typedef {import('../types.js').ApiKey} ApiKey */

/**
 * Bearer API-key authentication with the platform roles (`read|write|readwrite|admin`) plus this
 * service's `publish`. Thin wrapper over service-core's `ApiKeyAuth`: `GRANTS` extends core's
 * lattice with `publish` (which write-capable keys also satisfy) — core does not know what
 * "publish" means, so the table is passed to `require()` as data.
 */
export class ApiKeyAuth {
  /** Which roles satisfy each need. `publish` keys may only post events; write, readwrite and admin keys can do that too. */
  static GRANTS = /** @type {Record<string, readonly string[]>} */ ({ ...CoreApiKeyAuth.GRANTS, publish: ['publish', 'write', 'readwrite', 'admin'] });

  /** @param {ApiKey[]} apiKeys */
  constructor(apiKeys) {
    this.core = new CoreApiKeyAuth(apiKeys);
  }

  /** Fastify `onRequest` hook. */
  get hook() {
    return this.core.hook;
  }

  /**
   * Route-level guard on role, registered as `preValidation` so a key without the role gets 403 before
   * the body is validated.
   * @param {'read'|'write'|'publish'} need
   */
  static require(need) {
    return CoreApiKeyAuth.require(need, {
      roleOf: (request) => /** @type {any} */ (request).apiKey?.role,
      makeError: (n) => new WebhookError('FORBIDDEN', `this API key has no ${n} access`),
      grants: ApiKeyAuth.GRANTS,
    });
  }

  /**
   * @param {string} secret Presented secret.
   * @returns {ApiKey|undefined} Matching key.
   */
  identify(secret) {
    return /** @type {ApiKey|undefined} */ (/** @type {any} */ (this.core.identify(secret)));
  }
}
