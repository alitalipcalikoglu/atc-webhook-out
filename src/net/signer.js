import { Signer as CoreSigner } from '@atc-web/atc-service-core/http';

/**
 * HMAC-SHA256 delivery signing. Header value is `t=<unix seconds>,v2=<hex>[,v2=<hex>]` where
 * `v2 = HMAC(secret, "<t>.POST\n<path and query>\n<raw body>")`: the signature is bound to the
 * receiver's path, so one captured on `/hooks/orders` cannot be replayed against `/hooks/refunds`
 * within the timestamp tolerance. During a secret rotation the previous secret signs a second `v2`
 * so receivers can switch at their own pace. Receivers use {@link verify} with the method and path
 * of the request they got.
 *
 * Thin wrapper over service-core's `Signer`: `sign()` already matches core's `secrets[]` shape
 * exactly. `verify()` here still takes one secret at a time (this service's own original shape —
 * a receiver checks its own current secret against the header) rather than core's `secrets[]`
 * (which checks whether *any* of several secrets matches); wrapping the one secret in a
 * single-element array reuses core's digest/timing-safe-compare work without changing the call.
 */
export class Signer {
  static HEADER = 'x-webhook-signature';

  /**
   * @param {string} body
   * @param {number} timestamp Unix seconds.
   * @param {string[]} secrets Current first, then the previous one while it is still valid.
   * @param {{ method: string, path: string }} scope The delivery's method and path (with query).
   */
  static sign(body, timestamp, secrets, scope) {
    return CoreSigner.sign(body, timestamp, secrets, scope);
  }

  /**
   * @param {string} secret
   * @param {string} body
   * @param {string} header
   * @param {{ toleranceSec?: number, now?: number, scope: { method: string, path: string } }} opts
   */
  static verify(secret, body, header, opts) {
    return CoreSigner.verify([secret], body, header, opts);
  }

  /** The signed path of a receiver URL: path and query, without scheme or host. @param {URL|string} url */
  static pathOf(url) {
    const u = typeof url === 'string' ? new URL(url) : url;
    return `${u.pathname}${u.search}`;
  }

  /** @param {string} secret @param {string} body @param {number} t */
  static digest(secret, body, t) {
    return CoreSigner.digest(secret, body, t);
  }
}
