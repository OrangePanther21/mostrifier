# Cloudflare Worker Mostro Order Link Redirector

A stateless, zero-database redirector that turns long `mostro.network/app/#/order_link?link=...` URLs into short links on your own domain without exposing your VPS IP or running any extra server infrastructure.

## Privacy Notice

Any hosted redirector (including Cloudflare Workers) can see the IP address of traders who click the link and which order UUID was requested. Use a domain you control, keep `[observability] enabled = false` in `wrangler.toml`, and never tie a personally identifying domain to an anonymous Mostro node if you want strong operator anonymity.

## Setup (2 minutes)

1. Edit `wrangler.toml`:
   - Set `DEFAULT_MOSTRO_PUBKEY` to your Mostro node's 64-character hex pubkey.
   - Set `MOSTRO_RELAYS` to the comma-separated `wss://` relays your node uses.
   - Uncomment and set `routes` for your domain (e.g. `go.yourdomain.com/o/*`).

2. Deploy with Wrangler (or paste `worker.js` into the Cloudflare Dashboard):
   ```bash
   npx wrangler deploy
   ```

3. In Mostrifier **Settings → General & Order Link Settings → Order Deep Link Template**, set:
   - **Single Mostro node (shortest):**
     ```
     https://go.yourdomain.com/o/{orderId}
     ```
   - **Multiple Mostro nodes:**
     ```
     https://go.yourdomain.com/o/{nodePubkey}/{orderId}
     ```
   Leave **Order Link Shortener** set to **Disabled** — the template handles everything directly with zero API calls.

## Built-in Mostrifier Redirector Alternative (Self-Hosted Reverse Proxy)

If you prefer **dynamic per-node relays** and even shorter 7-character codes (`https://go.yourdomain.com/o/a7k2m9x`), enable **Built-in Redirector (`/o/:code`)** in Mostrifier **Settings → Order Link Shortener** and expose **only** `/o/*` via Caddy or Nginx:

### Caddy example
```caddyfile
go.yourdomain.com {
  log {
    output discard
  }
  handle /o/* {
    reverse_proxy 127.0.0.1:12598
  }
  handle {
    respond 404
  }
}
```

### Nginx example
```nginx
server {
  listen 443 ssl http2;
  server_name go.yourdomain.com;
  access_log off;

  location ^~ /o/ {
    proxy_pass http://127.0.0.1:12598;
    proxy_set_header Host $host;
  }

  location / {
    return 404;
  }
}
```
