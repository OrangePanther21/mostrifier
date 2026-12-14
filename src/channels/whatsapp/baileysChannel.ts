import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type ConnectionState,
  type WAMessageKey,
  type WASocket
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { ChannelType, RouteRule } from '../../config/schema.js';
import { resolveDataDir, securePrivateDirectory } from '../../storage/db.js';
import { logger, redactSecrets } from '../../utils/logger.js';
import { TorProxyManager } from '../../utils/tor.js';
import {
  ChannelConnectionState,
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../types.js';

const log = logger.child('whatsapp');

function readPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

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
  private readonly authDir: string;
  private groupCache: WhatsAppGroupInfo[] = [];
  private generation = 0;
  private lifecycle: Promise<void> = Promise.resolve();
  private readonly credentialWrites = new Set<Promise<void>>();
  private torProxy?: TorProxyManager;
  private activeProxyKey = 'direct';

  constructor(authDir?: string, torProxy?: TorProxyManager) {
    super();
    this.authDir = authDir || process.env.WHATSAPP_AUTH_PATH || path.join(resolveDataDir(), 'whatsapp-auth');
    this.torProxy = torProxy;
    securePrivateDirectory(this.authDir);
  }

  hasProxyChanged(): boolean {
    const nextKey = this.torProxy?.isActiveFor('whatsapp')
      ? `tor:${this.torProxy.getProxyUrl()}:${this.torProxy.getConfigError() ?? ''}`
      : 'direct';
    return nextKey !== this.activeProxyKey;
  }

  private hasSavedSession(): boolean {
    try {
      return fs.existsSync(path.join(this.authDir, 'creds.json'));
    } catch {
      return false;
    }
  }

  getStatus(): ChannelStatus {
    return {
      id: this.id,
      name: this.name,
      enabled: this.enabled,
      state: this.state,
      detail: this.detail,
      hasSavedSession: this.hasSavedSession(),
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

  start(): Promise<void> {
    if (this.enabled && (this.state === 'connected' || this.state === 'connecting' || this.state === 'qr_required')) {
      return this.lifecycle;
    }
    this.enabled = true;
    this.reconnectAttempts = 0;
    const generation = ++this.generation;
    return this.enqueueLifecycle(() => this.connect(generation));
  }

  stop(): Promise<void> {
    this.enabled = false;
    const generation = ++this.generation;
    this.clearReconnectTimer();
    this.accountInfo = undefined;

    return this.enqueueLifecycle(async () => {
      const sock = this.sock;
      this.sock = null;
      if (sock) {
        try {
          sock.end(undefined);
        } catch {
          // Ignore an already closed socket.
        }
      }
      await Promise.allSettled(Array.from(this.credentialWrites));
      if (this.generation === generation) {
        this.setState('disabled', 'Channel disabled');
        log.info('WhatsApp channel stopped');
      }
    });
  }

  logout(): Promise<void> {
    const generation = ++this.generation;
    this.clearReconnectTimer();
    this.accountInfo = undefined;
    this.groupCache = [];
    this.qrDataUrl = null;

    return this.enqueueLifecycle(async () => {
      const sock = this.sock;
      this.sock = null;
      if (sock) {
        if (this.state === 'connected') {
          try {
            await Promise.race([
              sock.logout(),
              new Promise<void>((resolve) => setTimeout(resolve, 4000))
            ]);
          } catch {
            // Ignore if already logged out or unreachable.
          }
        }
        try {
          sock.end(undefined);
        } catch {
          // Ignore an already closed socket.
        }
      }

      // A creds.update which started before logout may still be writing. Wait
      // for it before removal; all later obsolete writes are generation-gated.
      await this.clearAuthState();
      if (this.generation !== generation) return;

      log.info('WhatsApp session cleared');
      if (this.enabled) {
        await this.connect(generation);
      } else {
        this.setState('disabled');
      }
    });
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycle.catch(() => undefined).then(operation);
    this.lifecycle = result;
    return result;
  }

  private isSocketCurrent(generation: number, sock: WASocket): boolean {
    return this.enabled && this.generation === generation && this.sock === sock;
  }

  private async clearAuthState(): Promise<void> {
    await Promise.allSettled(Array.from(this.credentialWrites));
    if (fs.existsSync(this.authDir)) {
      fs.rmSync(this.authDir, { recursive: true, force: true });
    }
  }

  private trackCredentialWrite(
    generation: number,
    operation: () => Promise<void>,
    sock?: WASocket | null
  ): Promise<void> {
    const isCurrent = () =>
      this.enabled && this.generation === generation && (!sock || this.sock === sock);
    if (!isCurrent()) return Promise.resolve();

    const write = (async () => {
      if (!isCurrent()) return;
      await operation();
      securePrivateDirectory(this.authDir);
    })()
      .catch((err) => {
        if (this.generation === generation) {
          log.warn('Failed to persist WhatsApp credentials', { error: String(err) });
        }
      })
      .finally(() => this.credentialWrites.delete(write));
    this.credentialWrites.add(write);
    return write;
  }

  private async connect(generation: number): Promise<void> {
    if (!this.enabled || this.generation !== generation) return;

    securePrivateDirectory(this.authDir);
    this.setState('connecting', 'Connecting to WhatsApp...');
    if (!this.enabled || this.generation !== generation) return;

    try {
      // Never let a previous socket's writes race a fresh auth-state load.
      await Promise.allSettled(Array.from(this.credentialWrites));
      if (!this.enabled || this.generation !== generation) return;
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
      if (!this.enabled || this.generation !== generation) return;

      const useTor = Boolean(this.torProxy?.isActiveFor('whatsapp'));
      this.activeProxyKey = useTor
        ? `tor:${this.torProxy!.getProxyUrl()}:${this.torProxy!.getConfigError() ?? ''}`
        : 'direct';
      const torAgent = useTor ? this.torProxy!.getAgentFor('whatsapp') : undefined;

      let version: [number, number, number] | undefined;
      if (!useTor) {
        try {
          const fetched = await fetchLatestWaWebVersion();
          if (!this.enabled || this.generation !== generation) return;
          version = fetched.version;
          log.debug(`Using WhatsApp Web version ${version.join('.')}`);
        } catch (err) {
          if (!this.enabled || this.generation !== generation) return;
          log.warn('Could not fetch latest WhatsApp Web version, using Baileys default', {
            error: err instanceof Error ? err.message : String(err)
          });
        }
      } else {
        // Avoid direct clearnet fetch('https://web.whatsapp.com/sw.js') when routing WhatsApp through Tor.
        log.info('Connecting WhatsApp WebSocket via Tor SOCKS5H (skipping direct version check)');
      }

      const baileysLogger = pino({ level: 'silent' });
      let socketForAuth: WASocket | null = null;
      const guardedKeys: typeof state.keys = {
        get: state.keys.get.bind(state.keys),
        set: (data) =>
          this.trackCredentialWrite(
            generation,
            async () => {
              await state.keys.set(data);
            },
            socketForAuth
          ),
        ...(state.keys.clear
          ? {
              clear: () =>
                this.trackCredentialWrite(
                  generation,
                  async () => {
                    await state.keys.clear!();
                  },
                  socketForAuth
                )
            }
          : {}),
        ...(state.keys.list ? { list: state.keys.list.bind(state.keys) } : {}),
        ...(state.keys.listIds ? { listIds: state.keys.listIds.bind(state.keys) } : {})
      };
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        ...(torAgent ? { agent: torAgent, fetchAgent: torAgent } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(guardedKeys, baileysLogger as never)
        },
        logger: baileysLogger as never,
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000
      });
      socketForAuth = sock;

      if (!this.enabled || this.generation !== generation) {
        sock.end(undefined);
        return;
      }
      this.sock = sock;

      sock.ev.on('creds.update', () => {
        void this.trackCredentialWrite(generation, saveCreds, sock);
      });

      sock.ev.on('connection.update', (update) => {
        this.handleConnectionUpdate(generation, sock, update).catch((err) => {
          if (this.generation === generation) {
            log.warn('WhatsApp connection update failed', { error: String(err) });
          }
        });
      });
    } catch (err) {
      if (!this.enabled || this.generation !== generation) return;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      log.error('WhatsApp connection initialization failed', { error: msg });
      this.setState('error', msg);
      this.scheduleReconnect(10000, generation);
    }
  }

  private async handleConnectionUpdate(
    generation: number,
    sock: WASocket,
    update: Partial<ConnectionState>
  ): Promise<void> {
    if (!this.isSocketCurrent(generation, sock)) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      const terminal = process.env.WHATSAPP_QR_TERMINAL === 'true';
      log.info(terminal ? 'WhatsApp QR code received — scan via Web UI or terminal' : 'WhatsApp QR code received — scan via Web UI');
      if (terminal) {
        qrcodeTerminal.generate(qr, { small: true });
      }
      try {
        const dataUrl = await QRCode.toDataURL(qr, {
          width: 300,
          margin: 2,
          color: { dark: '#12161F', light: '#FFFFFF' }
        });
        if (!this.isSocketCurrent(generation, sock)) return;
        this.qrDataUrl = dataUrl;
      } catch (err) {
        if (!this.isSocketCurrent(generation, sock)) return;
        log.error('Failed to render QR data URL', { error: String(err) });
      }
      this.setState('qr_required', 'Scan QR code with WhatsApp Linked Devices');
      this.emit('qr', this.qrDataUrl);
    }

    if (!this.isSocketCurrent(generation, sock)) return;
    if (connection === 'open') {
      this.reconnectAttempts = 0;
      const user = sock.user;
      this.accountInfo = user
        ? {
            id: user.id?.split(':')[0],
            name: user.name
          }
        : undefined;
      log.info('WhatsApp connected via Baileys');
      this.setState('connected', 'Connected');
      if (this.isSocketCurrent(generation, sock)) {
        this.listGroups().catch(() => undefined);
      }
    }

    if (connection !== 'close' || !this.isSocketCurrent(generation, sock)) return;
    this.sock = null;
    const errObj = lastDisconnect?.error as {
      output?: { statusCode?: number; payload?: { message?: string } };
      message?: string;
    };
    const statusCode = errObj?.output?.statusCode;
    // @hapi/boom masks 5xx errors behind output.payload.message = "An internal server error occurred";
    // prefer errObj.message so the real Baileys reason (e.g. "Stream Errored (...)") is preserved.
    const reasonMsg = redactSecrets(errObj?.message || errObj?.output?.payload?.message || '');
    const loggedOut = statusCode === DisconnectReason.loggedOut;
    const restartRequired = statusCode === DisconnectReason.restartRequired;

    if (loggedOut) {
      log.warn('WhatsApp logged out by phone — clearing auth and generating new QR');
      this.accountInfo = undefined;
      this.scheduleReconnect(1500, generation, true);
    } else if (restartRequired) {
      // Normal post-QR-pairing handshake: WhatsApp requires an immediate socket restart.
      log.info('WhatsApp pairing completed — restarting socket to finish login...');
      this.setState('connecting', 'Finishing pairing handshake...');
      this.reconnectAttempts = 0;
      this.scheduleReconnect(250, generation);
    } else {
      const delayMs = Math.min(3000 * Math.pow(1.5, this.reconnectAttempts++), 60000);
      log.warn(
        `WhatsApp disconnected (code ${statusCode ?? 'unknown'}${reasonMsg ? `: ${reasonMsg}` : ''}), reconnecting in ${Math.round(delayMs / 1000)}s`
      );
      this.setState('disconnected', `Reconnecting (code ${statusCode ?? 'unknown'})...`);
      this.scheduleReconnect(delayMs, generation);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(delayMs: number, generation: number, clearAuth = false): void {
    if (!this.enabled || this.generation !== generation) return;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.enabled || this.generation !== generation) return;
      this.enqueueLifecycle(async () => {
        if (!this.enabled || this.generation !== generation) return;
        if (clearAuth) {
          await this.clearAuthState();
          this.accountInfo = undefined;
          if (!this.enabled || this.generation !== generation) return;
        }
        await this.connect(generation);
      }).catch((err) => log.error('Reconnect attempt failed', { error: String(err) }));
    }, delayMs);
  }

  async listGroups(forceRefresh = false): Promise<WhatsAppGroupInfo[]> {
    const sock = this.sock;
    if (!this.isReady() || !sock) {
      return this.groupCache;
    }
    if (!forceRefresh && this.groupCache.length > 0) {
      return this.groupCache;
    }
    try {
      const groups = await sock.groupFetchAllParticipating();
      if (this.sock !== sock || !this.isReady()) return this.groupCache;
      this.groupCache = Object.values(groups)
        .map((group) => ({
          jid: group.id,
          name: group.subject || group.id,
          participantsCount: group.participants?.length || 0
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

    if (target.groupJid && target.groupJid.endsWith('@g.us')) {
      return target.groupJid;
    }

    if (target.groupName) {
      const groups = await this.listGroups(true);
      const exact = groups.find((group) => group.name === target.groupName);
      if (exact) return exact.jid;
      const insensitive = groups.find((group) => group.name.toLowerCase() === target.groupName!.toLowerCase());
      if (insensitive) return insensitive.jid;
      throw new Error(`WhatsApp group "${target.groupName}" not found`);
    }

    throw new Error(`WhatsApp group JID or name is required on route "${route.name}"`);
  }

  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    const sock = this.sock;
    const generation = this.generation;
    if (!this.isReady() || !sock) {
      throw new Error('WhatsApp channel is not connected');
    }

    const jid = await this.resolveTargetJid(route);
    if (!this.isReady() || this.sock !== sock) {
      throw new Error('WhatsApp connection changed before sending');
    }
    let sent;
    if (payload.image) {
      const parsedDims =
        payload.image.width && payload.image.height
          ? { width: payload.image.width, height: payload.image.height }
          : payload.image.mimeType === 'image/png'
            ? readPngDimensions(payload.image.buffer)
            : null;
      sent = await sock.sendMessage(jid, {
        image: payload.image.buffer,
        mimetype: payload.image.mimeType,
        caption: payload.text,
        ...(parsedDims ? { width: parsedDims.width, height: parsedDims.height } : {})
      });
    } else {
      sent = await sock.sendMessage(jid, { text: payload.text });
    }
    if (!sent || !sent.key || !sent.key.id) {
      throw new Error('WhatsApp send returned without a message key');
    }
    if (!this.isSocketCurrent(generation, sock)) {
      // The old session produced this message, so only that socket can make a
      // reliable best-effort deletion. Never return it as a current receipt.
      try {
        await sock.sendMessage(jid, { delete: sent.key });
      } catch {
        // The old session may already be logged out; the error below prevents persistence.
      }
      log.warn('Discarded a late WhatsApp send from an obsolete session');
      throw new Error('WhatsApp connection changed after sending');
    }

    return {
      targetKey: jid,
      messageRef: JSON.stringify(sent.key)
    };
  }

  async deleteMessage(targetKey: string, messageRef: string): Promise<boolean> {
    const sock = this.sock;
    if (!this.isReady() || !sock) return false;
    try {
      const key = JSON.parse(messageRef) as WAMessageKey;
      await sock.sendMessage(targetKey, { delete: key });
      log.info('Deleted WhatsApp message');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Failed to delete WhatsApp message', {
        error: msg.split(targetKey).join('[target]')
      });
      return false;
    }
  }

  async pinMessage(targetKey: string, messageRef: string, durationSeconds = 86400): Promise<boolean> {
    const sock = this.sock;
    if (!this.isReady() || !sock) return false;
    try {
      const key = JSON.parse(messageRef) as WAMessageKey;
      // Baileys supports pin-in-chat message protocol (type 1 = pin, time in seconds).
      await sock.sendMessage(targetKey, {
        pin: key,
        type: 1,
        time: durationSeconds
      } as never);
      log.info('Pinned WhatsApp message');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.debug('WhatsApp pin not supported or lacked permissions', {
        error: msg.split(targetKey).join('[target]')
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
