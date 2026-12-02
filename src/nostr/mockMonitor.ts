import { EventEmitter } from 'events';
import { pubkeyToNpub } from '../config/store.js';
import { OrderRepository } from '../storage/orderRepo.js';
import { StatsRepository } from '../storage/statsRepo.js';
import { MostroNodeInfo, MostroOrder, OrderMonitor, RelayStatus } from './types.js';
import { logger } from '../utils/logger.js';

const log = logger.child('mock-monitor');

const MOCK_NODES: MostroNodeInfo[] = [
  {
    pubkey: 'a'.repeat(64),
    npub: pubkeyToNpub('a'.repeat(64)),
    name: 'Mostro Official (Mock)',
    about: 'Simulated Mostro P2P node for local development and testing',
    version: '0.19.0',
    fee: 0.006,
    minOrderAmount: 10000,
    maxOrderAmount: 2000000,
    fiatCurrencies: ['USD', 'EUR', 'ARS', 'VES', 'CUP'],
    protocolVersion: '2',
    escrowMode: 'lightning',
    maintenanceMode: false,
    bondEnabled: true,
    healthStatus: 'ok',
    healthUpdatedAt: Date.now(),
    lastSeenAt: Date.now()
  },
  {
    pubkey: 'b'.repeat(64),
    npub: pubkeyToNpub('b'.repeat(64)),
    name: 'EuroSats Mostro (Mock)',
    about: 'Simulated European Mostro community node',
    version: '0.19.0',
    fee: 0.004,
    minOrderAmount: 20000,
    maxOrderAmount: 5000000,
    fiatCurrencies: ['EUR', 'CHF', 'GBP', 'CZK'],
    protocolVersion: '2',
    escrowMode: 'lightning',
    maintenanceMode: false,
    bondEnabled: false,
    healthStatus: 'ok',
    healthUpdatedAt: Date.now(),
    lastSeenAt: Date.now()
  }
];

export class MockMostroMonitor extends EventEmitter implements OrderMonitor {
  private timer: NodeJS.Timeout | null = null;
  private counter = 1;
  private nextCheck: number | null = null;

  constructor(
    private readonly orderRepo: OrderRepository,
    private readonly statsRepo: StatsRepository
  ) {
    super();
  }

  async start(): Promise<void> {
    log.info('Starting Mock Mostro monitor (MOSTRO_USE_MOCK=true)');
    for (const node of MOCK_NODES) {
      this.orderRepo.upsertNode(node);
      this.statsRepo.recordNodeCheck(node.pubkey, true);
      this.emit('nodeDiscovered', node);
    }

    this.emit('ratesUpdated', {
      nodePubkey: MOCK_NODES[0].pubkey,
      publishedAt: Date.now(),
      source: 'mock',
      rates: {
        USD: 95000,
        EUR: 88000,
        GBP: 75000,
        CZK: 2210000,
        ARS: 112000000,
        VES: 4800000,
        USDT: 95000
      }
    });

    this.emit('relayStatusChanged', this.getRelayStatuses());

    this.nextCheck = Date.now() + 30000;
    this.timer = setInterval(() => {
      this.nextCheck = Date.now() + 30000;
      this.emitMockOrder();
    }, 30000);
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.nextCheck = null;
  }

  async reconcileNow(): Promise<void> {
    this.emitMockOrder();
  }

  getRelayStatuses(): RelayStatus[] {
    return [
      {
        url: 'wss://mock.mostro.local',
        connected: true,
        lastConnectedAt: Date.now(),
        lastError: null,
        source: 'bootstrap'
      }
    ];
  }

  getNextReconcileTime(): number | null {
    return this.nextCheck;
  }

  isReconciling(): boolean {
    return false;
  }

  emitMockOrder(): MostroOrder {
    const idx = this.counter++;
    const node = MOCK_NODES[idx % MOCK_NODES.length];
    const currencies = node.fiatCurrencies || ['USD', 'EUR'];
    const fiatCode = currencies[idx % currencies.length];
    const isRange = idx % 2 === 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const orderId = `mock-order-${idx}-${nowSec}`;

    const order: MostroOrder = {
      orderKey: `${node.pubkey}:${orderId}`,
      orderId,
      nodePubkey: node.pubkey,
      nodeNpub: node.npub,
      nodeName: node.name,
      kind: idx % 2 === 0 ? 'sell' : 'buy',
      status: 'pending',
      fiatCode,
      fiatAmount: isRange ? null : 150,
      minAmount: isRange ? 50 : null,
      maxAmount: isRange ? 300 : null,
      isRange,
      satsAmount: null,
      premium: idx % 3 === 0 ? 2 : idx % 3 === 1 ? 0 : -1.5,
      paymentMethods: fiatCode === 'EUR' ? ['SEPA Instant', 'Revolut'] : ['Bank Transfer', 'Strike'],
      rating: {
        totalReviews: 14 + idx,
        totalRating: 4.8,
        since: nowSec - 180 * 86400
      },
      network: 'mainnet',
      layer: 'lightning',
      publishedAt: nowSec * 1000,
      expiresAt: (nowSec + 24 * 3600) * 1000,
      expiration: (nowSec + 25 * 3600) * 1000,
      eventCreatedAt: nowSec
    };

    this.emit('order', order);
    return order;
  }
}
