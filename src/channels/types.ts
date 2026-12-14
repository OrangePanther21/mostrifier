import { EventEmitter } from 'events';
import { ChannelType, RouteRule } from '../config/schema.js';

export type ChannelConnectionState =
  | 'disabled'
  | 'disconnected'
  | 'connecting'
  | 'qr_required'
  | 'connected'
  | 'error';

export interface ChannelStatus {
  id: ChannelType;
  name: string;
  enabled: boolean;
  state: ChannelConnectionState;
  detail?: string;
  hasSavedSession?: boolean;
  qrDataUrl?: string | null;
  accountInfo?: {
    id?: string;
    name?: string;
    username?: string;
  };
}

export interface ChannelImageAttachment {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  filename: string;
  width?: number;
  height?: number;
}

export interface ChannelMessagePayload {
  /** Plain/WhatsApp markdown text (used as caption when `image` is attached) */
  text: string;
  /** Optional rich HTML text (used by Telegram; used as caption when `image` is attached) */
  html?: string;
  /** Optional inline CTA button (used by Telegram) */
  button?: {
    label: string;
    url: string;
  };
  /** Optional image attachment (e.g. periodic summary infographic PNG) */
  image?: ChannelImageAttachment;
}

export interface SentMessageReceipt {
  /** Serialized target identifier (e.g., WhatsApp JID or Telegram chat ID) */
  targetKey: string;
  /** Serialized channel-specific message reference used for later deletion/pinning */
  messageRef: string;
}

export interface NotificationChannel extends EventEmitter {
  readonly id: ChannelType;
  readonly name: string;

  start(): Promise<void>;
  stop(): Promise<void>;
  getStatus(): ChannelStatus;
  isReady(): boolean;

  send(route: RouteRule, payload: ChannelMessagePayload): Promise<SentMessageReceipt>;
  deleteMessage(targetKey: string, messageRef: string): Promise<boolean>;
  pinMessage(targetKey: string, messageRef: string, durationSeconds?: number): Promise<boolean>;
  sendTest(route: RouteRule): Promise<void>;
}
