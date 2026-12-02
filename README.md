<p align="center">
  <img src="./src/web/public/icon.png" alt="Mostrifier" width="128" />
</p>

# Mostrifier

Real-time [Mostro](https://mostro.network) P2P order book notifier over Nostr (NIP-69) with parallel **WhatsApp** and **Telegram** delivery, designed to run lightly alongside a Mostro node on a VPS, on **Umbrel**, or on **Start9 (StartOS)**.

---

## Features

- **Live Nostr Subscriptions + Reconciliation:** Subscribes to NIP-69 order events (`kind: 38383`) across Nostr relays with signature verification, conflict resolution by newest `created_at`, and periodic reconciliation for NIP-40 expirations.
- **Multi-Node Discovery & Pinning:** Automatically discovers Mostro nodes (`kind: 38385`, `kind: 0`, `kind: 38389`, `kind: 10002` NIP-65 relays) and lets you monitor all nodes or pin specific `npub`s (such as your own co-located Mostro node).
- **Parallel Multi-Channel Architecture:**
  - **WhatsApp (Baileys):** Free Linked-Device QR authentication over pure WebSocket — **no Chromium/Puppeteer**, **no paid WhatsApp Business API**, ~50 MB RAM footprint. Supports groups (with live group picker), contacts, delete-for-everyone, and message pinning.
  - **Telegram (grammY):** Supports channels, groups, and direct chats with inline **Buy/Sell on Mostro** deep-link buttons, auto-deletion, and pinning.
  - **Extensible Interface:** Clean `NotificationChannel` contract so Signal (`signal-cli-rest-api`) or Nostr DMs can be added without modifying routing or Nostr core logic.
- **Per-Channel / Per-Currency Routing:** Route specific currencies, Mostro nodes, order sides (`buy`/`sell`/`all`), languages (`EN`/`ES`), and customizable `mostro:` order deep links to different WhatsApp groups and Telegram channels in parallel.
- **Auto-Delete Inactive Orders:** Automatically deletes order messages across every channel where they were posted as soon as an order is taken, canceled, or expired (preserves messages if relays are temporarily unreachable).
- **Daily Summary Reports:** Timezone-aware scheduled reports filtered to your selected nodes, with BTC prices (from Mostro `kind: 30078` rate events with Yadio fallback), 24h price movement, top currencies by 24h volume (default cap 3, configurable), average premiums, Mostro node health, and configurable closing messages.
- **Mostro-Aligned Web UI:** Dark-first interface matching the official Mostro App & `mostro.network` design language (`#12161F` / `#1A2030` / `#92D64F` lime accent, Outfit/Manrope/JetBrains Mono fonts) with a dark/light theme toggle.

---

## Deployment

### 1. VPS Co-Located with Mostro (SSH Tunnel — Recommended)

Runs as a separate lightweight container (`< 256 MB` RAM) alongside `mostrod` + LND with **zero port exposure to the public internet** (same security model as ThunderHub). No git clone required:

```bash
mkdir -p ~/mostrifier && cd ~/mostrifier
curl -O https://raw.githubusercontent.com/OrangePanther21/mostrifier/main/deploy/vps/docker-compose.yml
docker compose up -d
```

To update later (your SQLite database and WhatsApp Linked Device session persist in `./data`):

```bash
docker compose pull && docker compose up -d
```

The container binds strictly to `127.0.0.1:12598` on the VPS loopback interface. To access the Web UI privately from your computer, open an encrypted SSH tunnel:

```bash
ssh -N -L 127.0.0.1:12598:127.0.0.1:12598 user@your-vps-ip
```

Then open **`http://127.0.0.1:12598`** in your browser to scan the WhatsApp QR code, configure Telegram, pin your Mostro node `npub`, and create notification routes.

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

Requires **Node.js 20+**.

```bash
npm install
cp .env.example .env

# Run with live Nostr relays
npm run dev

# Or run in deterministic mock mode (no Nostr relays required)
MOSTRO_USE_MOCK=true npm run dev
```

Open `http://127.0.0.1:12598`.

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
├── storage/                     # SQLite (WAL) repos for orders, sent messages, nodes & 24h stats
├── nostr/                       # NIP-69 parser, WebSocket relay pool, live monitor, mock monitor
├── pricing/                     # Mostro kind 30078 rates + Yadio fallback
├── routing/                     # Pure rule matcher + parallel fan-out dispatcher & deletion retries
├── formatting/                  # EN/ES WhatsApp markdown & Telegram HTML order/summary formatters
├── channels/
│   ├── types.ts                 # Unified NotificationChannel interface
│   ├── registry.ts              # Parallel channel lifecycle manager
│   ├── whatsapp/baileysChannel.ts
│   └── telegram/telegramChannel.ts
├── scheduler/dailySummary.ts    # Timezone-aware daily summary scheduler
└── web/                         # Express REST + SSE server & Mostro-styled Web UI
```

## License

MIT — see [LICENSE](./LICENSE).
