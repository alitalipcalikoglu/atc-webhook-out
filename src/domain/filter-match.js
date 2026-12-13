import { WebhookError } from './errors.js';

/** @typedef {import('../types.js').FilterRule} FilterRule */

/**
 * Payload filters: a subscription lists rules on the event's `data`; every rule must match for the
 * event to be queued for that subscription. Evaluated before a delivery exists, so a filtered-out
 * event leaves no trace in the subscription's history (same as a non-matching event type).
 */
export class FilterMatch {
  static OPS = /** @type {const} */ (['eq', 'neq', 'in', 'exists']);
  static MAX_RULES = 20;
  static MAX_PATH = 200;
  static MAX_IN = 50;
  static PATH = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

  /**
   * Validate and normalise rules. Throws `INVALID_FILTER`.
   * @param {unknown} raw
   * @returns {FilterRule[]}
   */
  static normalize(raw) {
    if (!Array.isArray(raw)) throw new WebhookError('INVALID_FILTER', 'filter must be an array of rules');
    if (raw.length > FilterMatch.MAX_RULES) throw new WebhookError('INVALID_FILTER', `at most ${FilterMatch.MAX_RULES} filter rules`);
    return raw.map((r, i) => {
      const rule = /** @type {Record<string, unknown>} */ (r);
      const where = `filter[${i}]`;
      if (typeof rule.path !== 'string' || rule.path.length > FilterMatch.MAX_PATH || !FilterMatch.PATH.test(rule.path)) throw new WebhookError('INVALID_FILTER', `${where}.path must be a dot path of letters, digits, _ and -`);
      const op = /** @type {FilterRule['op']} */ (rule.op);
      if (!FilterMatch.OPS.includes(op)) throw new WebhookError('INVALID_FILTER', `${where}.op must be one of ${FilterMatch.OPS.join(', ')}`);
      /** @type {FilterRule} */
      const out = { path: rule.path, op };
      if (op === 'exists') {
        if (rule.value !== undefined && typeof rule.value !== 'boolean') throw new WebhookError('INVALID_FILTER', `${where}.value must be a boolean for exists`);
        out.value = rule.value ?? true;
      } else if (op === 'in') {
        if (!Array.isArray(rule.value) || rule.value.length === 0 || rule.value.length > FilterMatch.MAX_IN || !rule.value.every(FilterMatch.#scalar)) throw new WebhookError('INVALID_FILTER', `${where}.value must be a non-empty array of up to ${FilterMatch.MAX_IN} scalars for in`);
        out.value = rule.value;
      } else {
        if (!FilterMatch.#scalar(rule.value)) throw new WebhookError('INVALID_FILTER', `${where}.value must be a string, number, boolean or null for ${op}`);
        out.value = rule.value;
      }
      return out;
    });
  }

  /**
   * Whether `data` passes every rule (an empty list passes everything).
   * @param {FilterRule[]} rules
   * @param {unknown} data
   */
  static matches(rules, data) {
    return rules.every((r) => FilterMatch.#one(r, FilterMatch.get(data, r.path)));
  }

  /** @param {FilterRule} r @param {unknown} v */
  static #one(r, v) {
    switch (r.op) {
      case 'exists': return (v !== undefined) === r.value;
      case 'eq': return FilterMatch.#scalar(v) && v === r.value;
      case 'neq': return v === undefined || !FilterMatch.#scalar(v) || v !== r.value;
      case 'in': return FilterMatch.#scalar(v) && /** @type {unknown[]} */ (r.value).includes(v);
      default: return false;
    }
  }

  /**
   * The value at a dot path, `undefined` when any segment is missing or crosses a non-object.
   * @param {unknown} data @param {string} path
   */
  static get(data, path) {
    /** @type {unknown} */
    let cur = data;
    for (const key of path.split('.')) {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      if (!Object.hasOwn(/** @type {object} */ (cur), key)) return undefined;
      cur = /** @type {Record<string, unknown>} */ (cur)[key];
    }
    return cur;
  }

  /** @param {unknown} v */
  static #scalar(v) {
    return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  }
}
