import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { BaileysWhatsAppChannel } from '../src/channels/whatsapp/baileysChannel.js';
import { AppDatabase } from '../src/storage/db.js';
import { OrderRepository } from '../src/storage/orderRepo.js';

const temporaryDirectories: string[] = [];

function makeTempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.tmp-permissions-'));
  temporaryDirectories.push(directory);
  return directory;
}

function mode(filePath: string): number {
  return fs.statSync(filePath).mode & 0o777;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe('private state permissions', () => {
  it('uses a private umask and secures existing DB, WAL, SHM, and data directory modes', () => {
    const root = makeTempDirectory();
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'mostrifier.db');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dataDir, 0o755);

    const first = new AppDatabase(dbPath);
    const repo = new OrderRepository(first);
    repo.upsertNode({ pubkey: 'a'.repeat(64), npub: 'npub1test', lastSeenAt: Date.now() });
    const stateFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((file) =>
      fs.existsSync(file)
    );
    for (const file of stateFiles) fs.chmodSync(file, 0o644);
    fs.chmodSync(dataDir, 0o755);

    // A second connection exercises startup handling of pre-existing state files.
    const second = new AppDatabase(dbPath);
    try {
      expect(process.umask()).toBe(0o077);
      expect(mode(dataDir)).toBe(0o700);
      for (const file of stateFiles) expect(mode(file)).toBe(0o600);
    } finally {
      second.close();
      first.close();
    }
  });

  it('secures existing WhatsApp auth directories and files without reading them', () => {
    const root = makeTempDirectory();
    const authDir = path.join(root, 'whatsapp-auth');
    const nestedDir = path.join(authDir, 'nested');
    fs.mkdirSync(nestedDir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(authDir, 'creds.json'), 'test fixture', { mode: 0o644 });
    fs.writeFileSync(path.join(nestedDir, 'key.json'), 'test fixture', { mode: 0o644 });
    fs.chmodSync(authDir, 0o755);
    fs.chmodSync(nestedDir, 0o755);
    fs.chmodSync(path.join(authDir, 'creds.json'), 0o644);
    fs.chmodSync(path.join(nestedDir, 'key.json'), 0o644);

    new BaileysWhatsAppChannel(authDir);

    expect(mode(authDir)).toBe(0o700);
    expect(mode(nestedDir)).toBe(0o700);
    expect(mode(path.join(authDir, 'creds.json'))).toBe(0o600);
    expect(mode(path.join(nestedDir, 'key.json'))).toBe(0o600);
  });
});
