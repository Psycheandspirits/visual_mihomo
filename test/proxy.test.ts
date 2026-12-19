import { expect, test } from 'bun:test';
import { rm, rmdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProxyLease, sameProxy, type ProxyBackend, type ProxySnapshot } from '../src/proxy';
import { atomicWrite, fileExists } from '../src/paths';

const target = { server: '127.0.0.1:7890', bypass: 'localhost;<local>' };
const before: ProxySnapshot = { flags: 13, values: { ProxyEnable: null, ProxyServer: { kind: 'String', data: 'old.example:80' }, ProxyOverride: null, AutoConfigURL: { kind: 'String', data: 'http://old.example/proxy.pac' }, AutoDetect: { kind: 'DWord', data: 1 } }, connections: { DefaultConnectionSettings: { kind: 'Binary', data: 'AAECAwQFBgcICQ==' }, SavedLegacySettings: null } };
const applied: ProxySnapshot = { ...before, flags: 3, values: { ...before.values, ProxyEnable: { kind: 'DWord', data: 1 }, ProxyServer: { kind: 'String', data: target.server }, ProxyOverride: { kind: 'String', data: target.bypass }, AutoConfigURL: null } };

async function withFixture(run: (lease: ProxyLease, path: string, fixture: { current: ProxySnapshot; inject: number; restore: number }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'vm-proxy-'));
  const path = join(root, 'journal.json');
  const fixture = { current: before, inject: 0, restore: 0 };
  const backend: ProxyBackend = {
    read: async () => fixture.current,
    inject: async (expected) => { expect(sameProxy(expected, fixture.current)).toBe(true); expect(await fileExists(path)).toBe(true); fixture.inject++; return fixture.current = applied; },
    restore: async (expected, snapshot) => { expect(sameProxy(expected, fixture.current)).toBe(true); fixture.restore++; return fixture.current = snapshot; },
  };
  try { await run(new ProxyLease(path, backend), path, fixture); }
  finally { await rm(path, { force: true }); await rmdir(root); }
}

test('journals PAC, autodetect and absence before injecting, then restores exactly', () => withFixture(async (lease, path, fixture) => {
  await lease.enable(target);
  await lease.enable(target);
  expect(fixture.inject).toBe(1);
  expect(await lease.restore()).toBe(true);
  expect(fixture.current).toEqual(before);
  expect(await fileExists(path)).toBe(false);
}));

test('recovers if the app died after injection before finalizing its journal', () => withFixture(async (lease, path, fixture) => {
  await atomicWrite(path, JSON.stringify({ version: 1, before, target }));
  fixture.current = applied;
  expect(await lease.restore()).toBe(true);
  expect(fixture.current).toEqual(before);
}));

test('does nothing without a journal, refuses to change a proxy edited externally', () => withFixture(async (lease, path, fixture) => {
  expect(await lease.restore()).toBe(false);
  await lease.enable(target);
  fixture.current = { ...applied, values: { ...applied.values, ProxyServer: { kind: 'String', data: 'new.example:81' } } };
  await expect(lease.restore()).rejects.toThrow('changed externally');
  expect(fixture.restore).toBe(0);
  expect(await fileExists(path)).toBe(true);
}));
