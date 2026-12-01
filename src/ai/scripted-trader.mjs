/** Deterministic offline Trader seam for PAPER acceptance scenarios. */
import { ConfigError } from '../config/config-error.mjs';

/**
 * Each script item is either a normal Trader outcome or `{ throw: string }`.
 * The last item is retained once the finite script is exhausted, which makes
 * a protective loop deterministic without enabling any network provider.
 */
export function createScriptedTrader(script) {
  if (!Array.isArray(script) || script.length === 0) throw new ConfigError('scripted trader requires a non-empty outcome sequence');
  let index = 0;
  return Object.freeze({
    async decide(request) {
      if (!request?.context) throw new ConfigError('scripted trader requires the same context shape as a real Trader');
      const item = script[Math.min(index++, script.length - 1)];
      if (item?.throw) throw new Error(String(item.throw));
      if (!item || typeof item !== 'object' || typeof item.ok !== 'boolean') throw new ConfigError('scripted trader item must be an outcome or throw record');
      return item;
    },
    calls: () => index,
  });
}
