import { describe, expect, it } from 'vitest';
import { AppConfigSchema } from '../src/config/schema.js';
import { sanitizeRelayUrl } from '../src/nostr/parser.js';
import { isOnionHostname, normalizeTorProxyUrl, TorProxyManager } from '../src/utils/tor.js';

describe('Tor outbound proxy support', () => {
  it('normalizes socks5:// and socks5h:// URLs to socks5h:// with default port 9050', () => {
    expect(normalizeTorProxyUrl('socks5://127.0.0.1:9050/')).toBe('socks5h://127.0.0.1:9050');
    expect(normalizeTorProxyUrl('socks5h://tor')).toBe('socks5h://tor:9050');
    expect(normalizeTorProxyUrl('socks5h://10.21.21.11:9050')).toBe('socks5h://10.21.21.11:9050');
    expect(normalizeTorProxyUrl('')).toBe('');
    expect(() => normalizeTorProxyUrl('http://127.0.0.1:8080')).toThrow(/socks5h/i);
  });

  it('detects .onion hostnames and only permits .onion relays when Tor Nostr routing is enabled', () => {
    const onionWs = 'ws://examplemostrorelay1234567890abcdef.onion';
    const onionWss = 'wss://examplemostrorelay1234567890abcdef.onion';

    expect(isOnionHostname('examplemostrorelay1234567890abcdef.onion')).toBe(true);
    expect(isOnionHostname('relay.mostro.network')).toBe(false);

    // Without allowOnionRelays, .onion URLs are rejected even with allowLocalRelays=true
    expect(sanitizeRelayUrl(onionWs, false, false)).toBeNull();
    expect(sanitizeRelayUrl(onionWss, false, false)).toBeNull();
    expect(sanitizeRelayUrl(onionWs, true, false)).toBeNull();

    // With allowOnionRelays=true (Tor Nostr enabled), both ws:// and wss:// .onion relays are allowed
    expect(sanitizeRelayUrl(onionWs, false, true)).toBe(onionWs);
    expect(sanitizeRelayUrl(onionWss, false, true)).toBe(onionWss);

    // Non-onion private IPs remain blocked when allowLocalRelays=false
    expect(sanitizeRelayUrl('ws://127.0.0.1:7777', false, true)).toBeNull();
  });

  it('configures TorProxyManager per target and fails closed on invalid proxy URLs', () => {
    const manager = new TorProxyManager();
    const defaults = AppConfigSchema.parse({}).tor;

    manager.configure(defaults);
    expect(manager.isEnabled()).toBe(false);
    expect(manager.getAgentFor('nostr')).toBeUndefined();
    expect(manager.getAgentFor('telegram')).toBeUndefined();

    const change1 = manager.configure({
      enabled: true,
      proxyUrl: 'socks5://127.0.0.1:9050',
      routeNostr: true,
      routePrices: true,
      routeTelegram: true,
      routeWhatsApp: false
    });
    expect(change1.changed).toBe(true);
    expect(change1.nostrChanged).toBe(true);
    expect(change1.whatsappChanged).toBe(false);
    expect(manager.getProxyUrl()).toBe('socks5h://127.0.0.1:9050');
    expect(manager.getAgentFor('nostr')).toBeDefined();
    expect(manager.getAgentFor('prices')).toBeDefined();
    expect(manager.getAgentFor('telegram')).toBeDefined();
    expect(manager.getAgentFor('whatsapp')).toBeUndefined();

    // Fail closed if enabled with empty/invalid proxy URL
    manager.configure({
      enabled: true,
      proxyUrl: '',
      routeNostr: true,
      routePrices: true,
      routeTelegram: true,
      routeWhatsApp: true
    });
    expect(manager.getConfigError()).toBeTruthy();
    expect(() => manager.getAgentFor('nostr')).toThrow();
    expect(() => manager.getAgentFor('whatsapp')).toThrow();

    manager.destroy();
  });
});
