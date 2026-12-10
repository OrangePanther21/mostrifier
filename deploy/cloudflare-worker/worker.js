/**
 * Zero-VPS stateless Mostro order link redirector for Cloudflare Workers.
 *
 * Usage:
 *   Single-node setup (shortest links):
 *     ORDER_LINK_TEMPLATE=https://go.yourdomain.com/o/{orderId}
 *     -> https://go.yourdomain.com/o/<uuid>
 *
 *   Multi-node setup (supports multiple Mostro nodes on one domain):
 *     ORDER_LINK_TEMPLATE=https://go.yourdomain.com/o/{nodePubkey}/{orderId}
 *     -> https://go.yourdomain.com/o/<64-hex-pubkey>/<uuid>
 *
 * Privacy:
 *   - Redirects ONLY to https://mostro.network/app/#/order_link?link=mostro%3A...
 *     (cannot be abused as an open redirector).
 *   - Sets `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and
 *     `X-Robots-Tag: noindex, nofollow`.
 *   - Logs nothing. Disable Workers Logs/Analytics in Cloudflare if desired.
 */

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_PUBKEY_REGEX = /^[0-9a-f]{64}$/i;

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);

    // Accepted routes:
    //   /o/<orderId>
    //   /o/<nodePubkey>/<orderId>
    let orderId = '';
    let nodePubkey = (env.DEFAULT_MOSTRO_PUBKEY || '').trim().toLowerCase();

    if (segments.length === 2 && segments[0] === 'o') {
      orderId = segments[1];
    } else if (segments.length === 3 && segments[0] === 'o') {
      nodePubkey = segments[1].toLowerCase();
      orderId = segments[2];
    } else {
      return new Response('Not Found', { status: 404 });
    }

    if (!UUID_REGEX.test(orderId) || !HEX_PUBKEY_REGEX.test(nodePubkey)) {
      return new Response('Invalid order link', { status: 400 });
    }

    const rawRelays = (env.MOSTRO_RELAYS || 'wss://relay.mostro.network')
      .split(',')
      .map((r) => r.trim())
      .filter((r) => /^wss:\/\/[^\s,]+$/i.test(r));

    const relaysParam = rawRelays.length > 0 ? rawRelays.join(',') : 'wss://relay.mostro.network';
    const mostroUri = `mostro:${orderId}?relays=${relaysParam}&mostro=${nodePubkey}`;
    const appBase = (env.MOSTRO_APP_BASE || 'https://mostro.network/app/#/order_link').replace(/\?+$/, '');
    const destination = `${appBase}?link=${encodeURIComponent(mostroUri)}`;

    return new Response(null, {
      status: 302,
      headers: {
        Location: destination,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow'
      }
    });
  }
};
