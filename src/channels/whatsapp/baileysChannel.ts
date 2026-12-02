import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type WAMessageKey,
  type WASocket
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { ChannelType, RouteRule } from '../../config/schema.js';
import { resolveDataDir } from '../../storage/db.js';
import { logger } from '../../utils/logger.js';
import {
  ChannelConnectionState,
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../types.js';

const log = logger.child('whatsapp');

export interface WhatsAppGroupInfo {
  jid: string;
  name: string;
  participantsCount: number;
}

export class BaileysWhatsAppChannel extends EventEmitter implements NotificationChannel {
  public readonly id: ChannelType = 'whatsapp';
  public readonly name = 'WhatsApp';

  private sock: WASocket | null = null;
  private enabled = false;
  private state: ChannelConnectionState = 'disabled';
  private detail?: string;
  private qrDataUrl: string | null = null;
  private accountInfo?: ChannelStatus['accountInfo'];
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private authDir: string;
  private groupCache: WhatsAppGroupInfo[] = [];

  constructor(authDir?: string) {
    super();
    this.authDir = authDir || process.env.WHATSAPP_AUTH_PATH || path.join(resolveDataDir(), 'whatsapp-auth');
  }

  getStatus(): ChannelStatus {
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: this.state,
      detail: this.detail,
      qrDataUrl: this.qrDataUrl,
      accountInfo: this.accountInfo
    };
  }

  isReady(): boolean {
    return this.enabled && this.state === 'connected' && this.sock !== null;
  }

  private setState(state: ChannelConnectionState, detail?: string): void {
    this.state = state;
    this.detail = detail;
    if (state !== 'qr_required') {
      this.qrDataUrl = null;
    }
    this.emit('statusChanged', this.getStatus());
  }

  async start(): Promise<void> {
    if (this.enabled && (this.state === 'connected' || this.state === 'connecting' || this.state === 'qr_required')) {
      return;
    }
    this.enabled = true;
    this.reconnectAttempts = 0;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.enabled = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
    this.accountInfo = undefined;
    this.setState('disabled', 'Channel disabled');
    log.info('WhatsApp channel stopped');
  }

  async logout(): Promise<void> {
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {
        // ignore if already logged out
      }
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
    if (fs.existsSync(this.authDir)) {
      fs.rmSync(this.authDir, { recursive: true, force: true });
    }
    this.accountInfo = undefined;
    this.groupCache = [];
    log.info('WhatsApp session cleared');
    if (this.enabled) {
      await this.connect();
    } else {
      this.setState('disabled');
    }
  }

  private async connect(): Promise<void> {
    if (!this.enabled) return;

    fs.mkdirSync(this.authDir, { recursive: true });
    this.setState('connecting', 'Connecting to WhatsApp...');

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
      let version: [number, number, number] | undefined;
      try {
        const fetched = await fetchLatestWaWebVersion();
        version = fetched.version;
        log.debug(`Using WhatsApp Web version ${version.join('.')}`);
      } catch {
        log.warn('Could not fetch latest WhatsApp Web version, using Baileys default');
      }

      const baileysLogger = pino({ level: 'silent' });
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, baileysLogger as never)
        },
        logger: baileysLogger as never,
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000
      });

      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          log.info('WhatsApp QR code received — scan via Web UI or terminal');
          qrcodeTerminal.generate(qr, { small: true });
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 300,
              margin: 2,
              color: { dark: '#12161F', light: '#FFFFFF' }
            });
          } catch (err) {
            log.error('Failed to render QR data URL', { error: String(err) });
          }
          this.setState('qr_required', 'Scan QR code with WhatsApp Linked Devices');
          this.emit('qr', this.qrDataUrl);
        }

        if (connection === 'open') {
          this.reconnectAttempts = 0;
          const user = sock.user;
          this.accountInfo = user
            ? {
                id: user.id?.split(':')[0],
                name: user.name
              }
            : undefined;
          log.info('WhatsApp connected via Baileys', { account: this.accountInfo?.id });
          this.setState('connected', 'Connected');
          // Pre-warm groups cache in background
          this.listGroups().catch(() => undefined);
        }

        if (connection === 'close') {
          this.sock = null;
          const errObj = lastDisconnect?.error as {
            output?: { statusCode?: number; payload?: { message?: string } };
            message?: string;
          };
          const statusCode = errObj?.output?.statusCode;
          const reasonMsg = errObj?.output?.payload?.message || errObj?.message || '';
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          const restartRequired = statusCode === DisconnectReason.restartRequired;

          if (!this.enabled) {
            this.setState('disabled');
            return;
          }

          if (loggedOut) {
            log.warn('WhatsApp logged out by phone — clearing auth and generating new QR');
            fs.rmSync(this.authDir, { recursive: true, force: true });
            this.accountInfo = undefined;
            this.scheduleReconnect(1500);
          } else if (restartRequired) {
            // Normal post-QR-pairing handshake: WhatsApp requires an immediate socket restart
            log.info('WhatsApp pairing completed — restarting socket to finish login...');
            this.setState('connecting', 'Finishing pairing handshake...');
            this.reconnectAttempts = 0;
            this.scheduleReconnect(250);
          } else {
            const delayMs = Math.min(3000 * Math.pow(1.5, this.reconnectAttempts++), 60000);
            log.warn(
              `WhatsApp disconnected (code ${statusCode ?? 'unknown'}${reasonMsg ? `: ${reasonMsg}` : ''}), reconnecting in ${Math.round(delayMs / 1000)}s`
            );
            this.setState('disconnected', `Reconnecting (code ${statusCode ?? 'unknown'})...`);
            this.scheduleReconnect(delayMs);
          }
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('WhatsApp connection initialization failed', { error: msg });
      this.setState('error', msg);
      if (this.enabled) {
        this.scheduleReconnect(10000);
      }
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.enabled) {
        this.connect().catch((err) => log.error('Reconnect attempt failed', { error: String(err) }));
      }
    }, delayMs);
  }

  async listGroups(forceRefresh = false): Promise<WhatsAppGroupInfo[]> {
    if (!this.isReady() || !this.sock) {
      return this.groupCache;
    }
    if (!forceRefresh && this.groupCache.length > 0) {
      return this.groupCache;
    }
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      this.groupCache = Object.values(groups)
        .map((g) => ({
          jid: g.id,
          name: g.subject || g.id,
          participantsCount: g.participants?.length || 0
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return this.groupCache;
    } catch (err) {
      log.warn('Failed to fetch WhatsApp groups', {
        error: err instanceof Error ? err.message : String(err)
      });
      return this.groupCache;
    }
  }

  private async resolveTargetJid(route: RouteRule): Promise<string> {
    const target = route.whatsappTarget;
    if (!target) {
      throw new Error(`Route "${route.name}" has no WhatsApp target configured`);
    }

    if (target.kind === 'contact') {
      const cc = (target.countryCode || '').replace(/\D/g, '');
      const num = (target.phoneNumber || '').replace(/\D/g, '');
      if (!cc || num.length < 6) {
        throw new Error(`Invalid WhatsApp contact number on route "${route.name}"`);
      }
      return `${cc}${num}@s.whatsapp.net`;
    }

    // Group target
    if (target.groupJid && target.groupJid.endsWith('@g.us')) {
      return target.groupJid;
    }

    if (target.groupName) {
      const groups = await this.listGroups(true);
      const exact = groups.find((g) => g.name === target.groupName);
      if (exact) return exact.jid;
      const insensitive = groups.find((g) => g.name.toLowerCase() === target.groupName!.toLowerCase());
      if (insensitive) return insensitive.jid;
      throw new Error(`WhatsApp group "${target.groupName}" not found`);
    }

    throw new Error(`WhatsApp group JID or name is required on route "${route.name}"`);
  }

  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    if (!this.isReady() || !this.sock) {
      throw new Error('WhatsApp channel is not connected');
    }

    const jid = await this.resolveTargetJid(route);
    const sent = await this.sock.sendMessage(jid, { text: payload.text });
    if (!sent || !sent.key || !sent.key.id) {
      throw new Error('WhatsApp send returned without a message key');
    }

    return {
      targetKey: jid,
      messageRef: JSON.stringify(sent.key)
    };
  }

  async deleteMessage(targetKey: string, messageRef: string): Promise<boolean> {
    if (!this.isReady() || !this.sock) {
      return false;
    }
    try {
      const key = JSON.parse(messageRef) as WAMessageKey;
      await this.sock.sendMessage(targetKey, { delete: key });
      log.info(`Deleted WhatsApp message ${key.id} in ${targetKey}`);
      return true;
    } catch (err) {
      log.warn('Failed to delete WhatsApp message', {
        targetKey,
        error: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  }

  async pinMessage(targetKey: string, messageRef: string, durationSeconds = 86400): Promise<boolean> {
    if (!this.isReady() || !this.sock) {
      return false;
    }
    try {
      const key = JSON.parse(messageRef) as WAMessageKey;
      // Baileys supports pin-in-chat message protocol (type 1 = pin, time in seconds: 86400 = 24h)
      await this.sock.sendMessage(targetKey, {
        pin: key,
        type: 1,
        time: durationSeconds
      } as never);
      log.info(`Pinned WhatsApp message ${key.id} in ${targetKey}`);
      return true;
    } catch (err) {
      log.debug('WhatsApp pin not supported or lacked permissions', {
        error: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  }

  async sendTest(route: RouteRule): Promise<void> {
    const text =
      '🧌 *Test Message from Mostrifier*\n\nIf you can see this message, WhatsApp notifications are working!';
    await this.send(route, { text });
  }
}
