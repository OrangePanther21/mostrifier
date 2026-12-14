import { EventEmitter } from 'events';
import { ChannelType, RouteRule } from '../../config/schema.js';
import { logger, redactSecrets } from '../../utils/logger.js';
import {
  ChannelConnectionState,
  ChannelMessagePayload,
  ChannelStatus,
  NotificationChannel,
  SentMessageReceipt
} from '../types.js';

const log = logger.child('signal');

const REQUEST_TIMEOUT_MS = 15_000;
const LINK_POLL_INTERVAL_MS = 4_000;
const LINK_POLL_MAX_ATTEMPTS = 45; // ~3 minutes
const GROUP_CACHE_TTL_MS = 60_000;
const MAX_QR_BYTES = 512 * 1024;
const MAX_JSON_RESPONSE_BYTES = 1024 * 1024; // 1 MiB
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export interface SignalGroupInfo {
  id: string;
  internalId?: string;
  name: string;
  membersCount: number;
  blocked?: boolean;
}

export interface SignalChannelOptions {
  fetchImpl?: typeof fetch;
  linkPollIntervalMs?: number;
  linkPollMaxAttempts?: number;
  requestTimeoutMs?: number;
}

interface SignalApiGroupRaw {
  id?: string;
  internal_id?: string;
  name?: string;
  members?: unknown[];
  blocked?: boolean;
}

export function normalizeSignalApiUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Signal API URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Signal API URL must not contain credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function normalizeSignalPhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const cleaned = trimmed.replace(/[\s()-]/g, '');
  if (!/^\+?\d{6,16}$/.test(cleaned)) return '';
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

/**
 * Signal uses UTF-16 offset style ranges rather than WhatsApp markdown, so strip
 * `*bold*` / `_italic_` markers cleanly into readable plain text.
 */
export function formatSignalText(whatsappText: string): string {
  return whatsappText
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,!?:;)])/gm, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s.,!?:;)])/gm, '$1$2');
}

async function readBoundedBytes(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(`Signal API response exceeded ${maxBytes} byte limit`);
    }
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Signal API response exceeded ${maxBytes} byte limit`);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = () => {
    reader.cancel().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Signal API response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

interface SignalResponseResult {
  ok: boolean;
  status: number;
  contentType: string;
  body: Buffer;
}

function normalizeTextModeError(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

/**
 * Signal notification channel backed by `bbernhard/signal-cli-rest-api`
 * (typically run as a co-located Docker Compose sidecar on an internal network).
 */
export class SignalChannel extends EventEmitter implements NotificationChannel {
  public readonly id: ChannelType = 'signal';
  public readonly name = 'Signal';

  private enabled = false;
  private apiUrl = '';
  private configuredPhone = '';
  private configuredPhoneRaw = '';
  private activeAccount = '';
  private state: ChannelConnectionState = 'disabled';
  private detail?: string;
  private qrDataUrl: string | null = null;
  private accountInfo?: ChannelStatus['accountInfo'];
  private groupCache: { fetchedAt: number; items: SignalGroupInfo[] } = { fetchedAt: 0, items: [] };
  private linkPollTimer: NodeJS.Timeout | null = null;
  private linkPollAttempts = 0;
  private generation = 0;

  private readonly fetchImpl: typeof fetch;
  private readonly linkPollIntervalMs: number;
  private readonly linkPollMaxAttempts: number;
  private readonly requestTimeoutMs: number;

  constructor(options: SignalChannelOptions = {}) {
    super();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.linkPollIntervalMs = options.linkPollIntervalMs ?? LINK_POLL_INTERVAL_MS;
    this.linkPollMaxAttempts = options.linkPollMaxAttempts ?? LINK_POLL_MAX_ATTEMPTS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  configure(enabled: boolean, apiUrl: string, phoneNumber: string): { changed: boolean } {
    let normalizedUrl = '';
    try {
      normalizedUrl = normalizeSignalApiUrl(apiUrl);
    } catch {
      normalizedUrl = apiUrl.trim();
    }
    const normalizedPhone = normalizeSignalPhone(phoneNumber);
    const changed =
      this.enabled !== enabled ||
      this.apiUrl !== normalizedUrl ||
      this.configuredPhone !== normalizedPhone ||
      this.configuredPhoneRaw !== phoneNumber.trim();

    this.enabled = enabled;
    this.apiUrl = normalizedUrl;
    this.configuredPhone = normalizedPhone;
    this.configuredPhoneRaw = phoneNumber.trim();
    return { changed };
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
    return this.enabled && this.state === 'connected' && Boolean(this.apiUrl) && Boolean(this.activeAccount);
  }

  private setState(state: ChannelConnectionState, detail?: string): void {
    this.state = state;
    this.detail = detail;
    if (state !== 'qr_required') {
      this.qrDataUrl = null;
    }
    this.emit('statusChanged', this.getStatus());
  }

  private clearLinkPoll(): void {
    if (this.linkPollTimer) {
      clearTimeout(this.linkPollTimer);
      this.linkPollTimer = null;
    }
    this.linkPollAttempts = 0;
  }

  private async requestBytes(
    endpointPath: string,
    init: RequestInit = {},
    options: { timeoutMs?: number; maxBytes?: number } = {}
  ): Promise<SignalResponseResult> {
    if (!this.apiUrl) {
      throw new Error('Signal API URL is not configured');
    }
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const maxBytes = options.maxBytes ?? MAX_JSON_RESPONSE_BYTES;
    const url = `${this.apiUrl}${endpointPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal
      });
      const limit = res.ok ? maxBytes : Math.min(maxBytes, MAX_ERROR_BODY_BYTES);
      const body = await readBoundedBytes(res, limit, controller.signal);
      return {
        ok: res.ok,
        status: res.status,
        contentType: (res.headers.get('content-type') || '').split(';')[0].trim(),
        body
      };
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new Error(`Signal API request timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchAccounts(): Promise<string[]> {
    const res = await this.requestBytes('/v1/accounts', { method: 'GET' });
    if (!res.ok) {
      const body = normalizeTextModeError(res.body.toString('utf8'));
      throw new Error(`Signal API /v1/accounts returned HTTP ${res.status}${body ? `: ${body}` : ''}`);
    }
    const parsed = JSON.parse(res.body.toString('utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => {
        if (typeof entry === 'string') return normalizeSignalPhone(entry);
        if (entry && typeof entry === 'object') {
          const obj = entry as { number?: unknown; account?: unknown };
          if (typeof obj.number === 'string') return normalizeSignalPhone(obj.number);
          if (typeof obj.account === 'string') return normalizeSignalPhone(obj.account);
        }
        return '';
      })
      .filter((num): num is string => Boolean(num));
  }

  async start(): Promise<void> {
    this.clearLinkPoll();
    const generation = ++this.generation;
    this.groupCache = { fetchedAt: 0, items: [] };

    if (!this.enabled) {
      this.activeAccount = '';
      this.accountInfo = undefined;
      this.setState('disabled', 'Channel disabled');
      return;
    }

    if (!this.apiUrl) {
      this.activeAccount = '';
      this.accountInfo = undefined;
      this.setState('error', 'Missing Signal REST API URL (e.g. http://signal-api:8080)');
      return;
    }

    try {
      this.apiUrl = normalizeSignalApiUrl(this.apiUrl);
    } catch (err) {
      this.activeAccount = '';
      this.accountInfo = undefined;
      this.setState('error', err instanceof Error ? err.message : 'Invalid Signal API URL');
      return;
    }

    if (this.configuredPhoneRaw && !this.configuredPhone) {
      // Never silently fall back to a different linked account.
      this.activeAccount = '';
      this.accountInfo = undefined;
      this.setState('error', 'The configured Signal phone number is invalid. Use international format, e.g. +420123456789.');
      return;
    }

    this.setState('connecting', 'Connecting to Signal API...');

    try {
      const accounts = await this.fetchAccounts();
      if (this.generation !== generation) return;

      if (this.configuredPhone) {
        if (accounts.length > 0 && !accounts.includes(this.configuredPhone)) {
          this.activeAccount = '';
          this.accountInfo = undefined;
          this.setState(
            'qr_required',
            `Configured account is not linked on Signal API yet (${accounts.length} linked). Scan QR to link or clear the phone number field.`
          );
          return;
        }
        if (accounts.includes(this.configuredPhone)) {
          this.markConnected(this.configuredPhone);
          return;
        }
      }

      if (accounts.length === 1) {
        this.markConnected(accounts[0]);
        return;
      }

      if (accounts.length > 1) {
        // Multiple linked accounts on the sidecar: pick configured or first one deterministically
        this.markConnected(this.configuredPhone && accounts.includes(this.configuredPhone) ? this.configuredPhone : accounts[0]);
        return;
      }

      this.activeAccount = '';
      this.accountInfo = undefined;
      this.setState('qr_required', 'Signal API reachable — link a Signal account via QR code');
      log.info('Signal API reachable with no linked account yet');
    } catch (err) {
      if (this.generation !== generation) return;
      this.activeAccount = '';
      this.accountInfo = undefined;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.setState('error', `Unable to reach Signal API: ${msg}`);
      log.error('Signal API connection check failed', { error: msg });
    }
  }

  private markConnected(account: string): void {
    this.clearLinkPoll();
    this.activeAccount = account;
    this.accountInfo = { id: account, name: account };
    this.qrDataUrl = null;
    this.emit('qr', null);
    this.setState('connected', 'Connected to Signal');
    log.info('Signal channel connected');
  }

  async stop(): Promise<void> {
    this.generation++;
    this.clearLinkPoll();
    this.activeAccount = '';
    this.accountInfo = undefined;
    this.qrDataUrl = null;
    this.groupCache = { fetchedAt: 0, items: [] };
    this.setState('disabled', 'Channel disabled');
    log.info('Signal channel stopped');
  }

  /**
   * Requests a device-linking QR code PNG from `signal-cli-rest-api`
   * (`GET /v1/qrcodelink?device_name=Mostrifier`) and polls `/v1/accounts`
   * until the newly linked account appears.
   */
  async requestLinkQr(deviceName = 'Mostrifier'): Promise<string> {
    if (!this.enabled) {
      throw new Error('Enable the Signal channel before linking a device');
    }
    if (!this.apiUrl) {
      throw new Error('Signal API URL is not configured');
    }
    if (this.state === 'connected') {
      throw new Error('A Signal account is already linked. Unlink it before generating a new QR code.');
    }

    const generation = this.generation;
    const safeName = deviceName.trim().slice(0, 48) || 'Mostrifier';
    const qrTimeoutMs = this.requestTimeoutMs === REQUEST_TIMEOUT_MS ? 25_000 : this.requestTimeoutMs;
    const res = await this.requestBytes(
      `/v1/qrcodelink?device_name=${encodeURIComponent(safeName)}`,
      { method: 'GET', headers: { Accept: 'image/png' } },
      { timeoutMs: qrTimeoutMs, maxBytes: MAX_QR_BYTES }
    );

    if (!res.ok) {
      const body = normalizeTextModeError(res.body.toString('utf8'));
      throw new Error(`Signal QR link failed (HTTP ${res.status})${body ? `: ${body}` : ''}`);
    }

    const contentType = res.contentType || 'image/png';
    if (res.body.byteLength === 0 || res.body.byteLength > MAX_QR_BYTES) {
      throw new Error('Signal API returned an invalid QR code image');
    }

    const dataUrl = `data:${contentType.startsWith('image/') ? contentType : 'image/png'};base64,${res.body.toString('base64')}`;
    if (this.generation !== generation) return dataUrl;

    this.qrDataUrl = dataUrl;
    this.setState('qr_required', 'Scan QR code in Signal → Settings → Linked Devices');
    this.emit('qr', dataUrl);
    this.scheduleLinkPoll(generation);
    return dataUrl;
  }

  private scheduleLinkPoll(generation: number): void {
    this.clearLinkPoll();
    const poll = async () => {
      if (this.generation !== generation || !this.enabled || this.state !== 'qr_required') {
        this.clearLinkPoll();
        return;
      }
      this.linkPollAttempts++;
      try {
        const accounts = await this.fetchAccounts();
        if (this.generation !== generation) return;
        const matched = this.configuredPhone
          ? accounts.find((a) => a === this.configuredPhone)
          : accounts[0];
        if (matched) {
          this.markConnected(matched);
          return;
        }
      } catch {
        // Keep polling while the sidecar finishes linking
      }

      if (this.linkPollAttempts >= this.linkPollMaxAttempts) {
        this.clearLinkPoll();
        this.qrDataUrl = null;
        this.emit('qr', null);
        this.setState('qr_required', 'QR code expired — click "Link Device (QR)" to generate a new one');
        return;
      }

      this.linkPollTimer = setTimeout(() => {
        void poll();
      }, this.linkPollIntervalMs);
    };

    this.linkPollTimer = setTimeout(() => {
      void poll();
    }, this.linkPollIntervalMs);
  }

  async listGroups(forceRefresh = false): Promise<SignalGroupInfo[]> {
    if (!this.isReady()) return [];
    const now = Date.now();
    if (!forceRefresh && this.groupCache.items.length > 0 && now - this.groupCache.fetchedAt < GROUP_CACHE_TTL_MS) {
      return this.groupCache.items;
    }

    const res = await this.requestBytes(`/v1/groups/${encodeURIComponent(this.activeAccount)}`, { method: 'GET' });
    if (!res.ok) {
      const body = normalizeTextModeError(res.body.toString('utf8'));
      throw new Error(`Failed to list Signal groups (HTTP ${res.status})${body ? `: ${body}` : ''}`);
    }

    const raw = JSON.parse(res.body.toString('utf8')) as unknown;
    const groups: SignalGroupInfo[] = Array.isArray(raw)
      ? raw
          .map((item): SignalGroupInfo | null => {
            if (!item || typeof item !== 'object') return null;
            const g = item as SignalApiGroupRaw;
            const id = typeof g.id === 'string' ? g.id.trim() : '';
            if (!id) return null;
            return {
              id,
              internalId: typeof g.internal_id === 'string' ? g.internal_id : undefined,
              name: typeof g.name === 'string' && g.name.trim() ? g.name.trim() : id,
              membersCount: Array.isArray(g.members) ? g.members.length : 0,
              blocked: g.blocked === true
            };
          })
          .filter((g): g is SignalGroupInfo => g !== null)
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

    this.groupCache = { fetchedAt: now, items: groups };
    return groups;
  }

  private async resolveRecipient(route: RouteRule): Promise<string> {
    const target = route.signalTarget;
    if (!target) {
      throw new Error(`Route "${route.name}" has no Signal target configured`);
    }

    if (target.kind === 'contact') {
      const rawRecipient = (target.recipient || '').trim();
      if (!rawRecipient) {
        throw new Error(`Route "${route.name}" is missing a Signal recipient phone number or username`);
      }
      const normalizedPhone = normalizeSignalPhone(rawRecipient);
      // Accept E.164 phone numbers, Signal UUIDs, or Signal usernames (e.g. alice.01)
      if (normalizedPhone) return normalizedPhone;
      if (/^[0-9a-f-]{36}$/i.test(rawRecipient) || /^[a-z0-9_.-]{3,64}$/i.test(rawRecipient)) {
        return rawRecipient;
      }
      throw new Error(`Route "${route.name}" has an invalid Signal contact recipient`);
    }

    if (target.groupId?.trim()) {
      return target.groupId.trim();
    }

    if (target.groupName?.trim()) {
      const needle = target.groupName.trim().toLowerCase();
      const findMatches = (groups: SignalGroupInfo[]) =>
        groups.filter((g) => !g.blocked && g.name.toLowerCase() === needle);
      // Use the short-lived cache first; only hit the API again on a miss.
      let matches = findMatches(await this.listGroups(false));
      if (matches.length === 0) matches = findMatches(await this.listGroups(true));
      if (matches.length === 0) {
        throw new Error(`Signal group "${target.groupName}" not found`);
      }
      if (matches.length > 1) {
        throw new Error(
          `Signal group name "${target.groupName}" is ambiguous (${matches.length} groups). Select the group from the list instead.`
        );
      }
      return matches[0].id;
    }

    throw new Error(`Route "${route.name}" has no Signal group ID or group name configured`);
  }

  async send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt> {
    if (!this.isReady()) {
      throw new Error('Signal channel is not connected');
    }

    const recipient = await this.resolveRecipient(route);
    const message = formatSignalText(payload.text);

    const attachmentData = payload.image
      ? `data:${payload.image.mimeType};filename=${payload.image.filename};base64,${payload.image.buffer.toString('base64')}`
      : null;

    const res = await this.requestBytes('/v2/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        number: this.activeAccount,
        recipients: [recipient],
        ...(attachmentData ? { base64_attachments: [attachmentData] } : {}),
        // Use Signal's normal multi-device sync transcript instead of self-messaging
        // so the host device treats sent messages as own outgoing messages and applies
        // remote-delete syncs consistently across both host and recipients.
        notify_self: false
      })
    });

    if (!res.ok) {
      const body = normalizeTextModeError(res.body.toString('utf8'));
      throw new Error(`Signal send failed (HTTP ${res.status})${body ? `: ${body}` : ''}`);
    }

    type SendEntry = {
      timestamp?: string | number;
      errors?: { recipients?: Array<{ reason?: string }> };
    };
    let rawData: SendEntry | SendEntry[] | null = null;
    try {
      rawData = JSON.parse(res.body.toString('utf8')) as SendEntry | SendEntry[];
    } catch {
      rawData = null;
    }
    // signal-cli-rest-api >= 0.102 returns an array of SendMessageResponse from /v2/send,
    // while older versions returned a single object.
    const entry = Array.isArray(rawData) ? rawData[0] : rawData;

    // The API answers HTTP 201 even when delivery to a recipient failed; the failure
    // is only reported in `errors.recipients`. Treating that as success would record a
    // receipt for a message nobody received.
    const failures = entry?.errors?.recipients ?? [];
    if (failures.length > 0) {
      const reasons = Array.from(
        new Set(failures.map((f) => (typeof f.reason === 'string' && f.reason ? f.reason : 'UNKNOWN')))
      ).join(', ');
      const isGroup = route.signalTarget?.kind === 'group';
      // For a group the sidecar reports one entry per member that could not be
      // reached. Fail the send when every other member failed, or when we don't
      // know the group's size yet (refreshing the group list once if missing).
      let groupInfo = isGroup ? this.groupCache.items.find((g) => g.id === recipient) : undefined;
      if (isGroup && !groupInfo) {
        try {
          const groups = await this.listGroups(false);
          groupInfo = groups.find((g) => g.id === recipient);
        } catch {
          // Ignore lookup error and fail conservatively below.
        }
      }
      const memberCount = groupInfo?.membersCount ?? 0;
      const allFailed = !isGroup || memberCount === 0 || failures.length >= Math.max(1, memberCount - 1);
      if (allFailed) {
        throw new Error(`Signal delivery failed (${reasons})`);
      }
      log.warn('Signal message was not delivered to some group members', {
        failed: failures.length,
        reasons
      });
    }

    const rawTs = entry?.timestamp;
    const parsedTs = rawTs !== undefined && rawTs !== null ? String(rawTs).trim() : '';
    let messageRef = parsedTs;
    if (!/^\d+$/.test(parsedTs)) {
      // Do not fabricate a timestamp: remote-delete accepts any value and reports
      // success without deleting anything. Mark the receipt as not deletable instead.
      messageRef = 'unknown';
      log.warn('Signal /v2/send response did not contain a valid message timestamp; remote delete is unavailable for this message');
    }

    return {
      targetKey: recipient,
      messageRef
    };
  }

  async deleteMessage(targetKey: string, messageRef: string): Promise<boolean> {
    if (!this.isReady()) return false;
    const timestamp = Number(messageRef);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return true;

    try {
      const res = await this.requestBytes(`/v1/remote-delete/${encodeURIComponent(this.activeAccount)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: targetKey,
          timestamp
        })
      });

      if (res.ok) {
        log.info(`Remote-deleted Signal message ${timestamp}`);
        return true;
      }

      const body = normalizeTextModeError(res.body.toString('utf8'));
      // Only a deliberate "too old / expired" answer is terminal. A bare 404 or a
      // generic "not found" usually means a wrong URL or a missing endpoint, and a
      // silently dropped receipt would leave the message in Signal forever.
      if (res.status === 400 && /too old|expired|deletion window/i.test(body)) {
        log.info(`Signal message ${timestamp} can no longer be remote-deleted`);
        return true;
      }

      log.warn('Failed to remote-delete Signal message', {
        status: res.status,
        error: body.split(targetKey).join('[target]')
      });
      return false;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).split(targetKey).join('[target]');
      log.warn('Failed to remote-delete Signal message', { error: msg });
      return false;
    }
  }

  async pinMessage(_targetKey: string, _messageRef: string): Promise<boolean> {
    // signal-cli-rest-api does not expose a message pinning endpoint
    return false;
  }

  async sendTest(route: RouteRule): Promise<void> {
    await this.send(route, {
      text: '🧌 *Test Message from Mostrifier*\n\nIf you can see this message, Signal notifications are working!'
    });
  }
}
