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
export class ChannelRegistry extends EventEmitter {
  private channels = new Map<ChannelType, NotificationChannel>();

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

  async syncWithConfig(cfg: AppConfig): Promise<void> {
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
        if (changed || prevStatus.state !== 'connected') {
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
        if (changed || prevStatus.state !== 'connected') {
          await sig.start();
        }
      } else if (prevStatus.state !== 'disabled') {
        await sig.stop();
      }
    }
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled(this.getAll().map((c) => c.stop()));
  }
}
