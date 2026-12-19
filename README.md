<p align="center">
  <img src="./src/web/public/icon.png" alt="Mostrifier" width="128" />
</p>

# Mostrifier

Real-time [Mostro](https://mostro.network) P2P order book notifier over Nostr (NIP-69) with parallel **WhatsApp**, **Telegram**, and **Signal** delivery, a real-time admin **Statistics** dashboard, scheduled **Daily** and **Weekly / Monthly / Quarterly** trade summaries (with ~40 KB PNG-8 infographics), optional link shortening, and outbound Tor support. Designed to run lightly alongside a Mostro node on a VPS, on **Umbrel**, or on **Start9 (StartOS)**.

---

## Screenshots

<p align="center">
  <img src="./assets/screenshots/ui-overview.png" alt="Mostrifier Dashboard Overview" width="100%" />
</p>

<details>
<summary><strong>More screenshots: Routing Rules &amp; Periodic Summary Builder</strong></summary>
<br />
<p align="center">
  <img src="./assets/screenshots/ui-routes.png" alt="Mostrifier Routes &amp; Alerts" width="100%" />
</p>
<p align="center">
  <img src="./assets/screenshots/ui-summaries-periodic.png" alt="Mostrifier Periodic Summaries Live Preview" width="100%" />
</p>
</details>

### Periodic Trade Summary Infographics (Dark &amp; Light)

<p align="center">
  <img src="./assets/screenshots/periodic-summary-dark.png" alt="Weekly Trade Summary Infographic — Dark Theme" width="46%" />
  &nbsp;&nbsp;
  <img src="./assets/screenshots/periodic-summary-light.png" alt="Weekly Trade Summary Infographic — Light Theme" width="46%" />
</p>

---

## Features

- **Live Nostr Subscriptions + Reconciliation:** Subscribes to NIP-69 order events (`kind: 38383`) across Nostr relays with signature verification, deterministic `created_at`/event-ID conflict resolution, local filter enforcement, bounded relay traffic, and NIP-40 expiration handling.
- **Multi-Node Discovery & Pinning:** Discovers Mostro nodes (`kind: 38385`, `kind: 0`, `kind: 38389`, `kind: 10002` NIP-65 relays) and supports explicit `npub` pinning. The secure default is selected-node mode; an empty selection monitors nothing.
- **Parallel Multi-Channel Architecture:**
  - **WhatsApp (Baileys):** Free Linked-Device QR authentication over pure WebSocket — **no Chromium/Puppeteer**, **no paid WhatsApp Business API**, ~50 MB RAM footprint. Supports groups (with live group picker), contacts, image attachments, delete-for-everyone, and message pinning.
  - **Telegram (grammY):** Supports channels, groups, and direct chats with inline **Buy/Sell on Mostro** deep-link buttons, photo reports, auto-deletion, and pinning.
  - **Signal (`signal-cli-rest-api`):** End-to-end encrypted alerts to Signal groups (with live group picker) and contacts, in-app Linked-Device QR pairing, image attachments, and automatic remote-delete for inactive orders. Runs as an opt-in Docker Compose sidecar (`--profile signal`) on VPS or connects to any existing `signal-cli-rest-api` instance.
  - **Extensible Interface:** Clean `NotificationChannel` contract so additional channels (e.g., Nostr DMs) can be added without modifying routing or Nostr core logic.
- **Per-Channel / Per-Currency Routing:** Route specific currencies, Mostro nodes, order sides (`buy`/`sell`/`all`), languages (`EN`/`ES`), optional hashtags, and customizable `mostro:` order deep links to different WhatsApp groups, Telegram channels, and Signal groups/contacts in parallel.
- **Optional Order Link Shortener:** Keep WhatsApp & Signal messages clean by shortening long `mostro.network` deep links via Mostrifier's built-in `/o/:code` redirector (SQLite-backed, zero click-IP logging, auto-expiring, expose only `/o/*` on your own domain), an optional external shortener API (self-hosted Shlink / YOURLS / custom endpoint, or `is.gd` with explicit privacy disclaimer), or the zero-VPS stateless Cloudflare Worker template in `deploy/cloudflare-worker/`.
- **Outbound Tor (`SOCKS5H`) Proxy Support:** Fail-closed outbound Tor routing configurable in **Settings → Tor Proxy** (or via `TOR_ENABLED`/`TOR_PROXY`), with per-target toggles for Nostr relays (including `.onion` relays), Yadio prices, Telegram, and optional WhatsApp, plus a built-in connectivity test against `check.torproject.org`. Runs with an opt-in Docker Compose sidecar (`--profile tor`) or any existing Tor daemon.
- **Auto-Delete Inactive Orders:** Automatically deletes order messages across every channel where they were posted as soon as an order is taken, canceled, or expired (preserves messages if relays are temporarily unreachable).
- **Daily Summary Reports:** Timezone-aware scheduled reports filtered to your selected nodes, with BTC prices (from explicitly selected Mostro `kind: 30078` publishers with Yadio fallback), 24h price movement, top currencies by 24h volume (default cap 3, configurable), configurable median premiums (completed trades with listed fallback, completed trades only, or all listed offers), Mostro node health, and configurable closing messages.
- **Real-Time Admin Statistics Dashboard:** Authenticated analytics tab backed directly by SQLite with interactive filters (range presets `24h`–`1y`, `All retained`, custom dates, Mostro node, side, currencies, timezone, and BTC price overlay), volume/trades + hourly BTC price overlay chart (with trade-implied fallback), 7×24 hourly activity heatmap, Buy vs. Sell premium trend, order funnel, sortable currency breakdown & node leaderboard, live SSE updates, streaming anonymous CSV exports (timeline & per-offer), and downloadable dark/light PNG analytics cards.
- **Weekly, Monthly & Quarterly Trade Summaries (Opt-In):** Scheduled settled-trade reports delivered as lightweight 4:5 (`900×1125`) **PNG-8 infographics (~40 KB, zero Chromium)** or text-only messages across Telegram, WhatsApp, and Signal. Includes dark & light card themes, customizable branding & drag-and-drop node icon upload (with automatic Nostr `kind: 0` icon fallback), 13 individually configurable metrics, 760-day raw trade history (enabling Year-over-Year comparisons) with exact all-time cumulative totals (`since <Month Year>`), per-route opt-in/format overrides, and a live preview builder.
- **Mostro-Aligned Web UI:** Dark-first interface matching the official Mostro App & `mostro.network` design language (`#12161F` / `#1A2030` / `#92D64F` lime accent, Outfit/Manrope/JetBrains Mono fonts) with a dark/light theme toggle.

---

## Deployment

### 1. VPS Co-Located with Mostro (SSH Tunnel — Recommended)

Runs as a separate non-root container (`< 256 MB` RAM) alongside `mostrod` with **zero public application-port exposure**. The UI requires authentication, exact Host validation, and same-origin JSON mutations. No git clone is required.

1. Download the Compose file and configuration example:

   ```bash
   mkdir -p ~/mostrifier && cd ~/mostrifier
   curl -O https://raw.githubusercontent.com/OrangePanther21/mostrifier/main/deploy/vps/docker-compose.yml
   curl -O https://raw.githubusercontent.com/OrangePanther21/mostrifier/main/deploy/vps/.env.example
   cp .env.example .env
   chmod 600 .env
   ```

2. Edit `.env` before starting anything:
   - Set `MOSTRIFIER_IMAGE` to the immutable multi-arch digest from the intended GitHub Release. Do not use `latest`.
   - Leave `WEB_AUTH_TOKEN` empty to create and manage your password in the Web UI on first run (or set a 24+ character random value via `openssl rand -hex 32` for headless/environment-managed auth).
   - Optionally set `MOSTRO_NODES` to your Mostro node's `npub`, or leave it empty to browse discovered nodes and pick which ones to monitor in the UI.
   - The default `WEB_ALLOWED_HOSTS` already matches the SSH tunnel below. If you change the browser hostname or port, replace this value with the exact Host header, including the port.

3. Create the state directory for the container's UID/GID 1000 and start it:

   ```bash
   sudo install -d -m 700 -o 1000 -g 1000 data
   docker compose pull
   docker compose up -d
   ```

To update later, deliberately replace `MOSTRIFIER_IMAGE` with the new reviewed release digest, then run `docker compose pull && docker compose up -d`. SQLite and the WhatsApp linked-device session persist in `./data`.

#### Optional: Enable Signal on VPS (`--profile signal`)

`deploy/vps/docker-compose.yml` includes an opt-in `signal-api` sidecar (`bbernhard/signal-cli-rest-api` in `json-rpc` mode) on an isolated internal Docker network (`signal_net`) with no public ports:

```bash
sudo install -d -m 700 -o 1000 -g 1000 signal-data
docker compose --profile signal pull
docker compose --profile signal up -d
```

Then open **Channels → Signal** in the Web UI (keep the default URL `http://signal-api:8080`), enable Signal, and click **Link Device (QR)** to pair from **Signal → Settings → Linked Devices**. When Signal expires old clients, bump `SIGNAL_API_IMAGE` in `.env` and run `docker compose --profile signal pull && docker compose --profile signal up -d`.

#### Optional: Enable Outbound Tor on VPS (`--profile tor`)

`deploy/vps/docker-compose.yml` also includes an opt-in `tor` sidecar (`socks5h://tor:9050`) isolated on `tor_net` with no public ports:

```bash
docker compose --profile tor pull
docker compose --profile tor up -d
```

You can combine both profiles (`docker compose --profile signal --profile tor up -d`). Then open **Settings → Tor Proxy** in the Web UI, set Proxy URL to `socks5h://tor:9050`, click **Test Tor Connection**, and enable Tor routing for the desired targets. Outbound Tor routing is fail-closed: enabled targets never silently fall back to clearnet if Tor is unreachable.

Open the private SSH tunnel:

```bash
ssh -N -L 127.0.0.1:12598:127.0.0.1:12598 user@your-vps-ip
```

Then open **`http://127.0.0.1:12598`** to create your dashboard password on first run (or sign in with `WEB_AUTH_TOKEN` if pre-configured in `.env`; HTTP Basic Auth with username **`mostrifier`** is also supported for API/scripted clients). Close the tunnel when you are finished.

### 2. Umbrel

Umbrel app manifests live in `deploy/umbrel/` (`umbrel-app.yml`, `docker-compose.yml`, `exports.sh`, `icon.png`).
No local Mostro node dependency is required — Mostrifier connects directly to Nostr relays and persists SQLite + WhatsApp credentials in `${APP_DATA_DIR}/data`.

### 3. Start9 (StartOS)

StartOS packaging files live in `deploy/start9/` (`manifest.yaml`, `Dockerfile.start9`, `Makefile`, `docker_entrypoint.sh`, `check-web.sh`, `instructions.md`, `icon.png`, `scripts/embassy.ts`).

To build and verify the `.s9pk` package (requires Docker Buildx, Deno, and `start-sdk`):

```bash
cd deploy/start9
make verify
```

---

## Local Development

Requires **Node.js 24+**.

```bash
npm install
cp .env.example .env
```

```bash
# Run with live Nostr relays
npm run dev

# Or run in deterministic mock mode (no Nostr relays required)
MOSTRO_USE_MOCK=true npm run dev
```

Open `http://127.0.0.1:12598` to create your dashboard password on first run (you can change it anytime in **Settings**, or pre-configure `WEB_AUTH_TOKEN` in `.env` for headless/environment-managed setups).

### Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Start development server with hot reload (`tsx watch`) |
| `npm run build` | Compile TypeScript to `dist/` and copy Web UI assets |
| `npm start` | Run compiled production build |
| `npm run typecheck` | Run strict TypeScript type checks (`tsc --noEmit`) |
| `npm test` | Run Vitest unit & integration test suite |

---

## Architecture Overview

```
src/
├── index.ts                     # Composition root & graceful shutdown
├── config/                      # Zod config schema & SQLite-backed store
├── storage/                     # SQLite (WAL) repos for orders, sent messages, nodes, short links & 760-day/all-time stats
├── nostr/                       # NIP-69 parser, WebSocket relay pool, live monitor, mock monitor
├── pricing/                     # Mostro kind 30078 rates + Yadio fallback
├── routing/                     # Pure rule matcher + parallel fan-out dispatcher & deletion retries
├── formatting/                  # EN/ES order/summary formatters + Resvg/UPNG-8 infographic renderer & Outfit fonts
├── channels/
│   ├── types.ts                 # Unified NotificationChannel interface (text + image attachments)
│   ├── registry.ts              # Parallel channel lifecycle manager
│   ├── whatsapp/baileysChannel.ts
│   ├── telegram/telegramChannel.ts
│   └── signal/signalChannel.ts
├── scheduler/                   # Timezone-aware daily & weekly/monthly/quarterly summary schedulers
└── web/                         # Authenticated Express REST + bounded SSE & Mostro-styled Web UI
```

## License

MIT — see [LICENSE](./LICENSE).
