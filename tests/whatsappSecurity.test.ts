import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaileysWhatsAppChannel } from '../src/channels/whatsapp/baileysChannel.js';
import { RouteRule } from '../src/config/schema.js';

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
});
