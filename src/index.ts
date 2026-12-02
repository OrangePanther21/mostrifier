import 'dotenv/config';
import { ChannelRegistry } from './channels/registry.js';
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
import { AppDatabase } from './storage/db.js';
import { OrderRepository } from './storage/orderRepo.js';
import { StatsRepository } from './storage/statsRepo.js';
import { logger } from './utils/logger.js';
import { WebServer } from './web/server.js';

const log = logger.child('app');

async function main() {
  log.info('Starting Mostrifier...');

  const database = new AppDatabase();
  const configStore = new ConfigStore(database);
  const orderRepo = new OrderRepository(database);
  const statsRepo = new StatsRepository(database);
  const priceService = new PriceService();

  // Channel registry (WhatsApp Baileys + Telegram Grammy in parallel)
  const channels = new ChannelRegistry();
  channels.register(new BaileysWhatsAppChannel());
  channels.register(new TelegramChannel());

  // Order monitor (live Nostr or mock)
  const useMock = process.env.MOSTRO_USE_MOCK === 'true';
  const monitor: OrderMonitor = useMock
    ? new MockMostroMonitor(orderRepo, statsRepo)
    : new MostroNostrMonitor(configStore, orderRepo, statsRepo);

  const dispatcher = new OrderDispatcher(configStore, orderRepo, statsRepo, channels, priceService);
  const summaryScheduler = new DailySummaryScheduler(
    configStore,
    orderRepo,
    statsRepo,
    channels,
    priceService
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
  });

  // React to runtime config changes from Web UI
  configStore.on('changed', async (next: AppConfig, prev: AppConfig) => {
    await channels.syncWithConfig(next);
    summaryScheduler.start();

    const relaysOrNodesChanged =
      JSON.stringify(next.relays) !== JSON.stringify(prev.relays) ||
      next.allowLocalRelays !== prev.allowLocalRelays ||
      next.nodeMonitorMode !== prev.nodeMonitorMode ||
      JSON.stringify(next.selectedNodes) !== JSON.stringify(prev.selectedNodes) ||
      next.reconcileIntervalMinutes !== prev.reconcileIntervalMinutes;

    if (relaysOrNodesChanged && monitor instanceof MostroNostrMonitor) {
      await monitor.applyConfigUpdate();
    }

    // If bot just transitioned from paused -> active, reconcile immediately so active orders flow
    if (next.botEnabled && !prev.botEnabled) {
      monitor.reconcileNow().catch((err) => log.warn('Initial reconcile failed', { error: String(err) }));
    }
  });

  // Start Web UI first so QR codes and setup are immediately reachable
  const webServer = new WebServer({
    configStore,
    orderRepo,
    statsRepo,
    channels,
    monitor,
    priceService,
    summaryScheduler
  });
  await webServer.start();

  // Start channels, Nostr monitor, retry loop, and daily summary scheduler
  await channels.syncWithConfig(configStore.get());
  await monitor.start();
  dispatcher.startRetryLoop();
  summaryScheduler.start();

  log.info('Mostrifier initialized and running');

  const shutdown = async (signal: string) => {
    log.info(`Received ${signal}, shutting down gracefully...`);
    summaryScheduler.stop();
    dispatcher.stopRetryLoop();
    await monitor.stop();
    await channels.stopAll();
    await webServer.stop();
    database.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('Fatal startup error', { error: err instanceof Error ? err.stack || err.message : String(err) });
  process.exit(1);
});
