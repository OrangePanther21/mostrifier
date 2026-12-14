import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaileysWhatsAppChannel } from '../src/channels/whatsapp/baileysChannel.js';
import { RouteRule } from '../src/config/schema.js';
import { logger } from '../src/utils/logger.js';

const tempDirs: string[] = [];
const channels: BaileysWhatsAppChannel[] = [];

afterEach(async () => {
  await Promise.all(channels.splice(0).map((channel) => channel.stop()));
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('WhatsApp session generation safety', () => {
  it('deletes and rejects a late send from an obsolete socket', async () => {
    const authDir = path.join(process.cwd(), 'tests', `.tmp-whatsapp-${Date.now()}-${Math.random()}`);
    tempDirs.push(authDir);
    const channel = new BaileysWhatsAppChannel(authDir);
    channels.push(channel);

    let resolveSend!: (value: { key: { id: string; remoteJid: string } }) => void;
    const pendingSend = new Promise<{ key: { id: string; remoteJid: string } }>((resolve) => {
      resolveSend = resolve;
    });
    const sock = {
      sendMessage: vi.fn()
        .mockImplementationOnce(() => pendingSend)
        .mockImplementationOnce(() => Promise.resolve({}))
    };
    (channel as unknown as {
      enabled: boolean;
      state: string;
      sock: unknown;
      generation: number;
    }).enabled = true;
    (channel as unknown as { state: string }).state = 'connected';
    (channel as unknown as { sock: unknown }).sock = sock;
    (channel as unknown as { generation: number }).generation = 1;

    const route: RouteRule = {
      id: 'route-1',
      name: 'Test',
      enabled: true,
      channel: 'whatsapp',
      whatsappTarget: { kind: 'group', groupJid: 'group@g.us' },
      currencies: [],
      nodes: [],
      side: 'all',
      language: 'EN',
      deleteInactive: true,
      dailySummary: false
    };
    const sending = channel.send(route, { text: 'test' });
    await vi.waitFor(() => expect(sock.sendMessage).toHaveBeenCalledTimes(1));

    (channel as unknown as { sock: unknown }).sock = null;
    (channel as unknown as { generation: number }).generation = 2;
    resolveSend({ key: { id: 'late-message', remoteJid: 'group@g.us' } });

    await expect(sending).rejects.toThrow('WhatsApp connection changed after sending');
    expect(sock.sendMessage).toHaveBeenCalledTimes(2);
    expect(sock.sendMessage.mock.calls[1][1]).toEqual({
      delete: { id: 'late-message', remoteJid: 'group@g.us' }
    });
  });

  it('reports hasSavedSession based on creds.json and clears auth on logout without hanging', async () => {
    const authDir = path.join(process.cwd(), 'tests', `.tmp-whatsapp-${Date.now()}-${Math.random()}`);
    tempDirs.push(authDir);
    const channel = new BaileysWhatsAppChannel(authDir);
    channels.push(channel);

    expect(channel.getStatus().hasSavedSession).toBe(false);

    fs.writeFileSync(path.join(authDir, 'creds.json'), '{}', { mode: 0o600 });
    expect(channel.getStatus().hasSavedSession).toBe(true);

    const sock = {
      logout: vi.fn(() => new Promise(() => {})),
      end: vi.fn()
    };
    (channel as unknown as { state: string; sock: unknown }).state = 'disconnected';
    (channel as unknown as { sock: unknown }).sock = sock;

    await channel.logout();

    expect(sock.logout).not.toHaveBeenCalled();
    expect(sock.end).toHaveBeenCalledTimes(1);
    expect(channel.getStatus().hasSavedSession).toBe(false);
  });

  it('logs the real Boom error message instead of masked 500 payload text', async () => {
    const authDir = path.join(process.cwd(), 'tests', `.tmp-whatsapp-${Date.now()}-${Math.random()}`);
    tempDirs.push(authDir);
    const channel = new BaileysWhatsAppChannel(authDir);
    channels.push(channel);

    const sock = { end: vi.fn() };
    (channel as unknown as { enabled: boolean; state: string; sock: unknown; generation: number }).enabled = true;
    (channel as unknown as { state: string }).state = 'connecting';
    (channel as unknown as { sock: unknown }).sock = sock;
    (channel as unknown as { generation: number }).generation = 1;

    const entries: string[] = [];
    const onLog = (entry: { message: string }) => entries.push(entry.message);
    logger.on('log', onLog);
    try {
      const boomLike = {
        message: 'Stream Errored (restart required or bad session)',
        output: {
          statusCode: 500,
          payload: { message: 'An internal server error occurred' }
        }
      };
      await (channel as unknown as {
        handleConnectionUpdate: (gen: number, s: unknown, u: unknown) => Promise<void>;
      }).handleConnectionUpdate(1, sock, {
        connection: 'close',
        lastDisconnect: { error: boomLike, date: new Date() }
      });

      const logged = entries.join('\n');
      expect(logged).toContain('Stream Errored (restart required or bad session)');
      expect(logged).not.toContain('An internal server error occurred');
    } finally {
      logger.off('log', onLog);
    }
  });

  it('includes image width and height when sending WhatsApp image attachments', async () => {
    const authDir = path.join(process.cwd(), 'tests', `.tmp-whatsapp-${Date.now()}-${Math.random()}`);
    tempDirs.push(authDir);
    const channel = new BaileysWhatsAppChannel(authDir);
    channels.push(channel);

    const sock = {
      sendMessage: vi.fn().mockResolvedValue({ key: { id: 'img-1', remoteJid: 'group@g.us' } })
    };
    (channel as unknown as {
      enabled: boolean;
      state: string;
      sock: unknown;
      generation: number;
    }).enabled = true;
    (channel as unknown as { state: string }).state = 'connected';
    (channel as unknown as { sock: unknown }).sock = sock;
    (channel as unknown as { generation: number }).generation = 1;

    const route: RouteRule = {
      id: 'route-1',
      name: 'Test',
      enabled: true,
      channel: 'whatsapp',
      whatsappTarget: { kind: 'group', groupJid: 'group@g.us' },
      currencies: [],
      nodes: [],
      side: 'all',
      language: 'EN',
      deleteInactive: true,
      dailySummary: false
    };

    const pngHeader = Buffer.alloc(24);
    pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    pngHeader.write('IHDR', 12, 'ascii');
    pngHeader.writeUInt32BE(900, 16);
    pngHeader.writeUInt32BE(1125, 20);

    await channel.send(route, {
      text: 'Weekly summary',
      image: {
        buffer: pngHeader,
        mimeType: 'image/png',
        filename: 'report.png'
      }
    });

    expect(sock.sendMessage).toHaveBeenCalledWith('group@g.us', {
      image: pngHeader,
      mimetype: 'image/png',
      caption: 'Weekly summary',
      width: 900,
      height: 1125
    });
  });
});
