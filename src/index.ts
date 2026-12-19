import 'dotenv/config';
import { ChannelRegistry } from './channels/registry.js';
import { SignalChannel } from './channels/signal/signalChannel.js';
import { TelegramChannel } from './channels/telegram/telegramChannel.js';
import { BaileysWhatsAppChannel } from './channels/whatsapp/baileysChannel.js';
import { AppConfig } from './config/schema.js';
import { ConfigStore } from './config/store.js';
import { MockMostroMonitor } from './nostr/mockMonitor.js';
import { MostroNostrMonitor } from './nostr/mostroMonitor.js';
import { ExchangeRatesPayload, MostroOrder, OrderMonitor } from './nostr/types.js';
import { PriceService } from './pricing/priceService.js';
import { OrderDispatcher } from './routing/dispatcher.js';
import { DailySummaryScheduler } from './scheduler/dailySummary.js';
import { PeriodicSummaryScheduler } from './scheduler/periodicSummary.js';
import { AppDatabase } from './storage/db.js';
import { OrderRepository } from './storage/orderRepo.js';
import { ShortLinkRepository } from './storage/shortLinkRepo.js';
import { StatsRepository } from './storage/statsRepo.js';
import { IconLoader } from './utils/iconLoader.js';
import { LinkShortenerService } from './utils/linkShortener.js';
import { logger } from './utils/logger.js';
import { TorProxyManager } from './utils/tor.js';
import { WebServer } from './web/server.js';

const log = logger.child('app');

async function main() {
  log.info('Starting Mostrifier...');

  const database = new AppDatabase();
  const configStore = new ConfigStore(database);
  const orderRepo = new OrderRepository(database);
  const statsRepo = new StatsRepository(database);
  const shortLinkRepo = new ShortLinkRepository(database);
  const initialConfig = configStore.get();
  const torProxy = new TorProxyManager();
  torProxy.configure(initialConfig.tor);
  const linkShortener = new LinkShortenerService(shortLinkRepo, torProxy);
  const priceService = new PriceService(torProxy);
  const trustedNostrNodes = initialConfig.nodeMonitorMode === 'selected'
    ? [...initialConfig.selectedNodes]
    : [];
  if (process.env.MOSTRO_USE_MOCK === 'true') trustedNostrNodes.push('a'.repeat(64));
  priceService.setTrustedNostrNodes(trustedNostrNodes);

  // Channel registry (WhatsApp Baileys + Telegram Grammy + Signal REST API in parallel)
  const channels = new ChannelRegistry();
  channels.register(new BaileysWhatsAppChannel(undefined, torProxy));
  channels.register(new TelegramChannel(torProxy));
  channels.register(new SignalChannel());

  // Order monitor (live Nostr or mock)
  const useMock = process.env.MOSTRO_USE_MOCK === 'true';
  const monitor: OrderMonitor = useMock
    ? new MockMostroMonitor(orderRepo, statsRepo)
    : new MostroNostrMonitor(configStore, orderRepo, statsRepo, torProxy);

  const dispatcher = new OrderDispatcher(
    configStore,
    orderRepo,
    statsRepo,
    channels,
    priceService,
    linkShortener,
    shortLinkRepo
  );
  const iconLoader = new IconLoader({ torProxy });
  const summaryScheduler = new DailySummaryScheduler(
    configStore,
    orderRepo,
    statsRepo,
    channels,
    priceService
  );
  const periodicSummaryScheduler = new PeriodicSummaryScheduler(
    configStore,
    orderRepo,
    statsRepo,
    channels,
    iconLoader
  );

  // Wire monitor events
  monitor.on('order', (order: MostroOrder) => {
    dispatcher.handleOrderEvent(order).catch((err) => {
      log.error('Order dispatch error', { orderId: order.orderId, error: String(err) });
    });
  });

  monitor.on('orderMissing', (orderKey: string, reason: string) => {
    dispatcher.handleOrderMissing(orderKey, reason).catch((err) => {
      log.error('Order removal handling error', { orderKey, error: String(err) });
    });
  });

  monitor.on('ratesUpdated', (payload: ExchangeRatesPayload) => {
    priceService.updateFromNostr(payload);
    try {
      const snapshot: Record<string, number> = {};
      for (const code of Object.keys(payload.rates || {})) {
        const median = priceService.getCachedBtcPrice(code);
        if (median !== null && median > 0) {
          snapshot[code.toUpperCase()] = median;
        }
      }
      if (Object.keys(snapshot).length > 0) {
        statsRepo.recordBtcPrices(snapshot);
      }
    } catch (err) {
      log.warn('Failed recording Nostr BTC rate snapshot', {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

  // React to runtime config changes from Web UI
  configStore.on('changed', (next: AppConfig, prev: AppConfig) => {
    const trusted = next.nodeMonitorMode === 'selected' ? [...next.selectedNodes] : [];
    if (useMock) trusted.push('a'.repeat(64));
    priceService.setTrustedNostrNodes(trusted);
    const torChanges = torProxy.configure(next.tor);
    void (async () => {
      const relaysOrNodesChanged =
        torChanges.nostrChanged ||
        JSON.stringify(next.relays) !== JSON.stringify(prev.relays) ||
        next.allowLocalRelays !== prev.allowLocalRelays ||
        next.nodeMonitorMode !== prev.nodeMonitorMode ||
        JSON.stringify(next.selectedNodes) !== JSON.stringify(prev.selectedNodes) ||
        next.reconcileIntervalMinutes !== prev.reconcileIntervalMinutes;

      // Relay sockets and channel clients are independent: apply them concurrently so a
      // slow channel start (e.g. Telegram through Tor) can never delay tearing down
      // direct relay connections after Tor is switched on.
      const results = await Promise.allSettled([
        channels.syncWithConfig(next),
        relaysOrNodesChanged && monitor instanceof MostroNostrMonitor
          ? monitor.applyConfigUpdate(torChanges.nostrChanged)
          : Promise.resolve()
      ]);
      for (const result of results) {
        if (result.status === 'rejected') {
          log.error('Failed to apply part of a configuration change', { error: String(result.reason) });
        }
      }
      summaryScheduler.start();
      periodicSummaryScheduler.start();

      if (next.botEnabled && !prev.botEnabled) {
        await monitor.reconcileNow();
      }
    })().catch((err) => {
      log.error('Failed to apply configuration change', { error: String(err) });
    });
  });

  // Start Web UI first so QR codes and setup are immediately reachable
  const webServer = new WebServer({
    configStore,
    orderRepo,
    statsRepo,
    shortLinkRepo,
    linkShortener,
    channels,
    monitor,
    priceService,
    summaryScheduler,
    periodicSummaryScheduler,
    iconLoader,
    torProxy
  });
  await webServer.start();

  // Start channels, Nostr monitor, retry loop, and summary schedulers
  await channels.syncWithConfig(configStore.get());
  channels.startRecoveryLoop();
  await monitor.start();
  dispatcher.startRetryLoop();
  summaryScheduler.start();
  periodicSummaryScheduler.start();

  log.info('Mostrifier initialized and running');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}, shutting down gracefully...`);
    summaryScheduler.stop();
    periodicSummaryScheduler.stop();
    dispatcher.stopRetryLoop();
    await Promise.all([webServer.stop(), monitor.stop()]);
    const [dispatcherDrained, summaryDrained, periodicDrained] = await Promise.all([
      dispatcher.drain(),
      summaryScheduler.drain(),
      periodicSummaryScheduler.drain()
    ]);
    if (!dispatcherDrained || !summaryDrained || !periodicDrained) {
      log.warn('Shutdown continued with timed-out background work');
    }
    await channels.stopAll();
    torProxy.destroy();
    database.close();
    process.exit(0);
  };

  const requestShutdown = (signal: string) => {
    shutdown(signal).catch((err) => {
      log.error('Graceful shutdown failed', { error: String(err) });
      process.exit(1);
    });
  };
  process.on('SIGINT', () => requestShutdown('SIGINT'));
  process.on('SIGTERM', () => requestShutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('Fatal startup error', { error: err instanceof Error ? err.stack || err.message : String(err) });
  process.exit(1);
});
