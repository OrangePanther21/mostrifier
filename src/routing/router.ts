import { AppConfig, RouteRule } from '../config/schema.js';
import { MostroOrder } from '../nostr/types.js';

/**
 * Pure routing matcher: returns all enabled routes that should receive a given order.
 */
export function matchRoutesForOrder(order: MostroOrder, config: AppConfig): RouteRule[] {
  return config.routes.filter((route) => {
    if (!route.enabled) return false;

    // Revalidate the current global trust boundary for queued/async work too.
    // An empty selected-node list deliberately matches nothing.
    if (
      config.nodeMonitorMode === 'selected' &&
      !config.selectedNodes.includes(order.nodePubkey.toLowerCase())
    ) {
      return false;
    }

    // Channel must be enabled globally
    if (route.channel === 'whatsapp' && !config.channels.whatsapp.enabled) return false;
    if (route.channel === 'telegram' && !config.channels.telegram.enabled) return false;
    if (route.channel === 'signal' && !config.channels.signal.enabled) return false;

    // Side filter
    if (route.side !== 'all' && route.side !== order.kind) return false;

    // Currency filter (empty = all currencies)
    if (route.currencies.length > 0 && !route.currencies.includes(order.fiatCode.toUpperCase())) {
      return false;
    }

    // Node filter (empty = all monitored nodes)
    if (route.nodes.length > 0 && !route.nodes.includes(order.nodePubkey.toLowerCase())) {
      return false;
    }

    return true;
  });
}
