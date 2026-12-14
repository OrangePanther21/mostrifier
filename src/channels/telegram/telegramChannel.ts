import { EventEmitter } from 'events';
import { Bot, InlineKeyboard, InputFile } from 'grammy';
import { ChannelType, RouteRule } from '../../config/schema.js';
import { logger, redactSecrets } from '../../utils/logger.js';
import { TorProxyManager } from '../../utils/tor.js';
import {
  ChannelConnectionState,
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../types.js';

const log = logger.child('telegram');

export class TelegramChannel extends EventEmitter implements NotificationChannel {
  public readonly id: ChannelType = 'telegram';
  public readonly name = 'Telegram';

  private bot: Bot | null = null;
  private botToken = '';
  private enabled = false;
  private state: ChannelConnectionState = 'disabled';
  private detail?: string;
  private accountInfo?: ChannelStatus['accountInfo'];
  private torProxy?: TorProxyManager;
  private activeProxyKey = '';
  private generation = 0;

  constructor(torProxy?: TorProxyManager) {
    super();
    this.torProxy = torProxy;
  }

  configure(enabled: boolean, botToken: string): { changed: boolean } {
    const normalizedToken = botToken.trim();
    const nextProxyKey = this.torProxy?.isActiveFor('telegram')
      ? `tor:${this.torProxy.getProxyUrl()}:${this.torProxy.getConfigError() ?? ''}`
      : 'direct';
    const changed =
      this.enabled !== enabled ||
      this.botToken !== normalizedToken ||
      this.activeProxyKey !== nextProxyKey;
    this.enabled = enabled;
    this.botToken = normalizedToken;
    this.activeProxyKey = nextProxyKey;
    return { changed };
  }

  getStatus(): ChannelStatus {
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: this.state,
      detail: this.detail,
      accountInfo: this.accountInfo
    };
  }

  isReady(): boolean {
    return this.enabled && this.state === 'connected' && this.bot !== null;
  }

  private setState(state: ChannelConnectionState, detail?: string): void {
    this.state = state;
    this.detail = detail;
    this.emit('statusChanged', this.getStatus());
  }

  async start(): Promise<void> {
    // A newer start()/stop() invalidates any in-flight start so a slow, stale
    // attempt (e.g. created before Tor was enabled) can never overwrite the
    // current bot or state.
    const generation = ++this.generation;
    if (!this.enabled) {
      this.setState('disabled', 'Channel disabled');
      return;
    }
    if (!this.botToken) {
      this.setState('error', 'Missing Telegram bot token');
      return;
    }

    this.setState('connecting', 'Verifying Telegram bot token...');
    try {
      const torAgent = this.torProxy?.isActiveFor('telegram')
        ? this.torProxy.getAgentFor('telegram')
        : undefined;
      const bot = new Bot(
        this.botToken,
        torAgent
          ? {
              client: {
                baseFetchConfig: {
                  agent: torAgent as never,
                  compress: true
                }
              }
            }
          : undefined
      );
      const me = await bot.api.getMe();
      if (this.generation !== generation) return;
      this.bot = bot;
      this.accountInfo = {
        id: String(me.id),
        name: me.first_name,
        username: me.username ? `@${me.username}` : undefined
      };
      this.setState(
        'connected',
        `Connected as ${this.accountInfo.username || me.first_name}${torAgent ? ' (via Tor)' : ''}`
      );
      log.info(
        `Telegram bot connected as ${this.accountInfo.username || me.first_name}${torAgent ? ' via Tor' : ''}`
      );
    } catch (err) {
      if (this.generation !== generation) return;
      this.bot = null;
      this.accountInfo = undefined;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.setState('error', `Authentication failed: ${msg}`);
      log.error('Telegram bot verification failed', { error: msg });
    }
  }

  async stop(): Promise<void> {
    this.generation++;
    this.bot = null;
    this.accountInfo = undefined;
    this.setState('disabled', 'Channel disabled');
    log.info('Telegram channel stopped');
  }

  private getChatId(route: RouteRule): string {
    const chatId = route.telegramTarget?.chatId?.trim();
    if (!chatId) {
      throw new Error(`Route "${route.name}" has no Telegram chat/channel ID configured`);
    }
    return chatId;
  }

  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    if (!this.isReady() || !this.bot) {
      throw new Error('Telegram channel is not connected');
    }

    const chatId = this.getChatId(route);
    const keyboard =
      payload.button && /^https?:\/\//i.test(payload.button.url)
        ? new InlineKeyboard().url(payload.button.label, payload.button.url)
        : undefined;

    const sent = payload.image
      ? await this.bot.api.sendPhoto(
          chatId,
          new InputFile(payload.image.buffer, payload.image.filename),
          {
            caption: (payload.html || payload.text).slice(0, 1024),
            parse_mode: payload.html ? 'HTML' : undefined,
            ...(keyboard ? { reply_markup: keyboard } : {})
          }
        )
      : await this.bot.api.sendMessage(chatId, payload.html || payload.text, {
          parse_mode: payload.html ? 'HTML' : undefined,
          link_preview_options: { is_disabled: true },
          ...(keyboard ? { reply_markup: keyboard } : {})
        });

    return {
      targetKey: String(sent.chat.id),
      messageRef: String(sent.message_id)
    };
  }

  async deleteMessage(targetKey: string, messageRef: string): Promise<boolean> {
    if (!this.isReady() || !this.bot) return false;
    const msgId = parseInt(messageRef, 10);
    if (isNaN(msgId)) return true;

    try {
      await this.bot.api.deleteMessage(targetKey, msgId);
      log.info(`Deleted Telegram message ${msgId}`);
      return true;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).split(targetKey).join('[target]');
      // Treat already-deleted messages as successfully removed
      if (msg.includes('message to delete not found') || msg.includes("message can't be deleted")) {
        log.info(`Telegram message ${msgId} already gone`);
        return true;
      }
      log.warn('Failed to delete Telegram message', { msgId, error: msg });
      return false;
    }
  }

  async pinMessage(targetKey: string, messageRef: string): Promise<boolean> {
    if (!this.isReady() || !this.bot) return false;
    const msgId = parseInt(messageRef, 10);
    if (isNaN(msgId)) return false;

    try {
      await this.bot.api.pinChatMessage(targetKey, msgId, { disable_notification: true });
      log.info(`Pinned Telegram message ${msgId}`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.debug('Telegram pin failed (missing admin rights or unsupported)', {
        error: msg.split(targetKey).join('[target]')
      });
      return false;
    }
  }

  async sendTest(route: RouteRule): Promise<void> {
    await this.send(route, {
      text: 'Test Message from Mostrifier',
      html: '🧌 <b>Test Message from Mostrifier</b>\n\nIf you can see this message, Telegram notifications are working!'
    });
  }
}
