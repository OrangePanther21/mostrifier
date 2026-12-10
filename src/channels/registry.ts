import { EventEmitter } from 'events';
import { AppConfig, ChannelType } from '../config/schema.js';
import { ChannelStatus, NotificationChannel } from './types.js';
import { BaileysWhatsAppChannel } from './whatsapp/baileysChannel.js';
import { TelegramChannel } from './telegram/telegramChannel.js';
import { SignalChannel } from './signal/signalChannel.js';
import { logger } from '../utils/logger.js';

const log = logger.child('channels');

/**
 * Registry managing all notification channels in parallel.
 * Adding a new channel (e.g., Signal or Nostr DM) only requires implementing
 * NotificationChannel and registering it here.
 */
const RECOVERY_INTERVAL_MS = 30_000;

function isRestartableState(state: ChannelStatus['state']): boolean {
  return state === 'error' || state === 'disabled' || state === 'disconnected';
}

export class ChannelRegistry extends EventEmitter {
  private channels = new Map<ChannelType, NotificationChannel>();
  private syncChain: Promise<void> = Promise.resolve();
  private latestConfig: AppConfig | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;

  register(channel: NotificationChannel): void {
    this.channels.set(channel.id, channel);
    channel.on('statusChanged', (status: ChannelStatus) => {
      this.emit('statusChanged', status);
    });
    channel.on('qr', (qrDataUrl: string | null) => {
      this.emit('qr', { channel: channel.id, qrDataUrl });
    });
  }

  get<T extends NotificationChannel = NotificationChannel>(id: ChannelType): T | undefined {
    return this.channels.get(id) as T | undefined;
  }

  getAll(): NotificationChannel[] {
    return Array.from(this.channels.values());
  }

  getAllStatuses(): ChannelStatus[] {
    return this.getAll().map((c) => c.getStatus());
  }

  /**
   * Applies configuration to every channel. Calls are serialized so overlapping
   * config changes can never interleave start()/stop() on the same channel.
   */
  syncWithConfig(cfg: AppConfig): Promise<void> {
    this.latestConfig = cfg;
    const run = this.syncChain.catch(() => undefined).then(() => this.applyConfig(cfg));
    this.syncChain = run;
    return run;
  }

  /**
   * Periodically retries enabled channels stuck in `error`/`disconnected` (for
   * example a Signal sidecar or Telegram that was not reachable at boot).
   * Channels that are connected, connecting or waiting for a QR scan are left alone.
   */
  startRecoveryLoop(intervalMs = RECOVERY_INTERVAL_MS): void {
    if (this.recoveryTimer) return;
    this.recoveryTimer = setInterval(() => {
      if (!this.latestConfig) return;
      const needsRecovery = this.getAll().some((c) => {
        const status = c.getStatus();
        if (!status.enabled || c.id === 'whatsapp') return false;
        return status.state === 'error' || status.state === 'disconnected';
      });
      if (!needsRecovery) return;
      // Enqueue behind any active sync and always read the latest config at
      // execution time so recovery can never replay an older snapshot.
      const run = this.syncChain.catch(() => undefined).then(() => {
        if (!this.latestConfig) return;
        return this.applyConfig(this.latestConfig);
      });
      this.syncChain = run;
      run.catch((err) => log.warn('Channel recovery attempt failed', { error: String(err) }));
    }, intervalMs);
    this.recoveryTimer.unref?.();
  }

  stopRecoveryLoop(): void {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private async applyConfig(cfg: AppConfig): Promise<void> {
    const wa = this.get<BaileysWhatsAppChannel>('whatsapp');
    if (wa) {
      if (cfg.channels.whatsapp.enabled) {
        if (wa.getStatus().state === 'disabled') {
          wa.start().catch((err) => log.error('Failed to start WhatsApp channel', { error: String(err) }));
        } else if (wa.hasProxyChanged()) {
          await wa.stop();
          wa.start().catch((err) => log.error('Failed to restart WhatsApp channel', { error: String(err) }));
        }
      } else if (wa.getStatus().state !== 'disabled') {
        await wa.stop();
      }
    }

    const tg = this.get<TelegramChannel>('telegram');
    if (tg) {
      const prevStatus = tg.getStatus();
      const shouldRun = cfg.channels.telegram.enabled && Boolean(cfg.channels.telegram.botToken);
      const { changed } = tg.configure(cfg.channels.telegram.enabled, cfg.channels.telegram.botToken);

      if (shouldRun) {
        if (changed || isRestartableState(prevStatus.state)) {
          await tg.start();
        }
      } else if (prevStatus.state !== 'disabled') {
        await tg.stop();
      } else if (cfg.channels.telegram.enabled && !cfg.channels.telegram.botToken) {
        await tg.start(); // Sets clear error status
      }
    }

    const sig = this.get<SignalChannel>('signal');
    if (sig) {
      const prevStatus = sig.getStatus();
      const { changed } = sig.configure(
        cfg.channels.signal.enabled,
        cfg.channels.signal.apiUrl,
        cfg.channels.signal.phoneNumber
      );

      if (cfg.channels.signal.enabled) {
        // Unrelated config saves must not restart a channel that is connected,
        // connecting, or showing a QR code the user is currently scanning.
        if (changed || isRestartableState(prevStatus.state)) {
          await sig.start();
        }
      } else if (prevStatus.state !== 'disabled') {
        await sig.stop();
      }
    }
  }

  async stopAll(): Promise<void> {
    this.stopRecoveryLoop();
    await Promise.allSettled(this.getAll().map((c) => c.stop()));
  }
}
