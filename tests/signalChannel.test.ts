import { describe, expect, it, vi } from 'vitest';
import {
  formatSignalText,
  normalizeSignalApiUrl,
  normalizeSignalPhone,
  SignalChannel
} from '../src/channels/signal/signalChannel.js';
import { ChannelRegistry } from '../src/channels/registry.js';
import { AppConfigSchema, RouteRule } from '../src/config/schema.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('SignalChannel', () => {
  it('normalizes API URLs, phone numbers, and strips WhatsApp markdown markers', () => {
    expect(normalizeSignalApiUrl('http://signal-api:8080/')).toBe('http://signal-api:8080');
    expect(() => normalizeSignalApiUrl('ftp://signal-api:8080')).toThrow(/http/);

    expect(normalizeSignalPhone('595 981 123-456')).toBe('+595981123456');
    expect(normalizeSignalPhone('+1 (555) 234-5678')).toBe('+15552345678');
    expect(normalizeSignalPhone('invalid')).toBe('');

    const formatted = formatSignalText('*SELL Order — Mostro*\n💰 *Amount:* 500,000 PYG\n_3 more currencies_');
    expect(formatted).toBe('SELL Order — Mostro\n💰 Amount: 500,000 PYG\n3 more currencies');
  });

  it('connects automatically when /v1/accounts returns a linked account', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === 'http://signal-api:8080/v1/accounts') {
        return jsonResponse(['+595981123456']);
      }
      return new Response('Not found', { status: 404 });
    });

    const channel = new SignalChannel({ fetchImpl: fetchMock as unknown as typeof fetch });
    channel.configure(true, 'http://signal-api:8080', '');
    await channel.start();

    expect(channel.isReady()).toBe(true);
    expect(channel.getStatus().state).toBe('connected');
    expect(channel.getStatus().accountInfo?.id).toBe('+595981123456');
  });

  it('enters qr_required when no account is linked, generates QR, and completes linking on poll', async () => {
    let accounts: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === 'http://signal-api:8080/v1/accounts') {
        return jsonResponse(accounts);
      }
      if (url.startsWith('http://signal-api:8080/v1/qrcodelink')) {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' }
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const channel = new SignalChannel({
      fetchImpl: fetchMock as unknown as typeof fetch,
      linkPollIntervalMs: 10,
      linkPollMaxAttempts: 5
    });
    channel.configure(true, 'http://signal-api:8080', '');
    await channel.start();

    expect(channel.isReady()).toBe(false);
    expect(channel.getStatus().state).toBe('qr_required');

    const qrEvents: Array<string | null> = [];
    channel.on('qr', (qr: string | null) => qrEvents.push(qr));

    const qrDataUrl = await channel.requestLinkQr('MostrifierTest');
    expect(qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(qrEvents[0]).toBe(qrDataUrl);

    // Simulate user scanning the QR code on their phone
    accounts = ['+595981999888'];
    await new Promise((resolve) => setTimeout(resolve, 45));

    expect(channel.isReady()).toBe(true);
    expect(channel.getStatus().state).toBe('connected');
    expect(channel.getStatus().accountInfo?.id).toBe('+595981999888');
    expect(qrEvents[qrEvents.length - 1]).toBeNull();

    await channel.stop();
  });

  it('lists groups, resolves group by name, sends formatted message, and remote-deletes inactive orders', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/v1/accounts')) {
        return jsonResponse(['+595981123456']);
      }
      if (url.includes('/v1/groups/')) {
        return jsonResponse([
          { id: 'group.cHlnLWdyb3Vw', name: 'PYG Traders', members: ['+1', '+2', '+3'] },
          { id: 'group.ZXVyLWdyb3Vw', name: 'EUR Traders', members: ['+1'] }
        ]);
      }
      if (url.endsWith('/v2/send')) {
        return jsonResponse([{ timestamp: '1700000123456' }], 201);
      }
      if (url.includes('/v1/remote-delete/')) {
        return jsonResponse({ timestamp: '1700000123999' }, 201);
      }
      return new Response('Not found', { status: 404 });
    });

    const channel = new SignalChannel({ fetchImpl: fetchMock as unknown as typeof fetch });
    channel.configure(true, 'http://signal-api:8080', '+595981123456');
    await channel.start();

    const groups = await channel.listGroups(true);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ id: 'group.ZXVyLWdyb3Vw', name: 'EUR Traders', membersCount: 1 });

    const route: RouteRule = {
      id: 'sig-pyg',
      name: 'PYG Signal Group',
      enabled: true,
      channel: 'signal',
      signalTarget: { kind: 'group', groupName: 'PYG Traders' },
      currencies: ['PYG'],
      nodes: [],
      side: 'all',
      language: 'ES',
      deleteInactive: true,
      dailySummary: true
    };

    const receipt = await channel.send(route, {
      text: '*Orden de VENTA*\n💰 *Monto:* 1,000,000 PYG'
    });
    expect(receipt).toEqual({
      targetKey: 'group.cHlnLWdyb3Vw',
      messageRef: '1700000123456'
    });

    const sendCall = calls.find((c) => c.url.endsWith('/v2/send'));
    expect(sendCall?.body).toEqual({
      message: 'Orden de VENTA\n💰 Monto: 1,000,000 PYG',
      number: '+595981123456',
      recipients: ['group.cHlnLWdyb3Vw'],
      notify_self: false
    });

    const deleted = await channel.deleteMessage(receipt.targetKey, receipt.messageRef);
    expect(deleted).toBe(true);
    const deleteCall = calls.find((c) => c.url.includes('/v1/remote-delete/'));
    expect(deleteCall?.method).toBe('DELETE');
    expect(deleteCall?.body).toEqual({
      recipient: 'group.cHlnLWdyb3Vw',
      timestamp: 1700000123456
    });
  });

  it('syncs Signal lifecycle via ChannelRegistry', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      if (String(input).endsWith('/v1/accounts')) return jsonResponse(['+595981123456']);
      return new Response('Not found', { status: 404 });
    });

    const registry = new ChannelRegistry();
    const signal = new SignalChannel({ fetchImpl: fetchMock as unknown as typeof fetch });
    registry.register(signal);

    const enabledCfg = AppConfigSchema.parse({
      channels: {
        whatsapp: { enabled: false },
        telegram: { enabled: false, botToken: '' },
        signal: { enabled: true, apiUrl: 'http://signal-api:8080', phoneNumber: '' }
      }
    });
    await registry.syncWithConfig(enabledCfg);
    expect(signal.isReady()).toBe(true);

    const disabledCfg = AppConfigSchema.parse({
      channels: {
        whatsapp: { enabled: false },
        telegram: { enabled: false, botToken: '' },
        signal: { enabled: false, apiUrl: 'http://signal-api:8080', phoneNumber: '' }
      }
    });
    await registry.syncWithConfig(disabledCfg);
    expect(signal.getStatus().state).toBe('disabled');
  });

  it('enforces streaming body timeout and byte ceiling on Signal API responses', async () => {
    // 1. Stalled response body must time out instead of hanging after headers arrive
    const stalledFetch = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const slowChannel = new SignalChannel({
      fetchImpl: stalledFetch as unknown as typeof fetch,
      requestTimeoutMs: 40
    });
    slowChannel.configure(true, 'http://signal-api:8080', '');
    await slowChannel.start();
    expect(slowChannel.getStatus().state).toBe('error');
    expect(slowChannel.getStatus().detail).toMatch(/timed out/i);

    // 2. Oversized QR response body must be aborted before buffering unbounded memory
    const oversizedFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/accounts')) {
        return jsonResponse([]);
      }
      const chunk = new Uint8Array(256 * 1024);
      let count = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          count++;
          if (count <= 5) controller.enqueue(chunk);
          else controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'image/png' }
      });
    });

    const bigChannel = new SignalChannel({ fetchImpl: oversizedFetch as unknown as typeof fetch });
    bigChannel.configure(true, 'http://signal-api:8080', '');
    await bigChannel.start();
    await expect(bigChannel.requestLinkQr('Mostrifier')).rejects.toThrow(/byte limit/i);
  });
});
