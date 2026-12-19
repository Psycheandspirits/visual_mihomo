import { expect, test } from 'bun:test';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managedConfig } from '../src/config';
import { atomicWrite, dataPaths, readJSON } from '../src/paths';
import { downloadVerified, exeFromZip } from '../src/download';

test('retains routing and node names but overrides unsafe listeners and credentials', () => {
  const result = managedConfig(`port: 7890\nsocks-port: 7891\nallow-lan: true\nexternal-controller: ":9090"\nexternal-controller-pipe: unsafe\nsecret: unsafe\ntun: {enable: true}\ndns: {enable: true, listen: "0.0.0.0:7874"}\nproxy-groups: [{name: "节点 A", type: select, proxies: [DIRECT]}]\nprofile: {store-selected: true, store-fake-ip: true}\nrules: ["GEOIP,CN,DIRECT"]\n`);
  expect(Bun.YAML.parse(result.yaml)).toMatchObject({ 'allow-lan': false, 'bind-address': '127.0.0.1', 'external-controller': '127.0.0.1:9090', 'external-controller-cors': { 'allow-origins': ['http://127.0.0.1:8910'], 'allow-private-network': false }, tun: { enable: false }, profile: { 'store-selected': false, 'store-fake-ip': true }, dns: { listen: '127.0.0.1:7874' }, 'proxy-groups': [{ name: '节点 A' }], rules: ['GEOIP,CN,DIRECT'] });
  expect(result.yaml).not.toContain('unsafe');
  expect(result.ports).toEqual([9090, 7890, 7891, 7874]);
  expect(result.proxyPort).toBe(7890);
  expect(() => managedConfig('port: 9090')).toThrow('distinct');
  expect(() => managedConfig('listeners: [{name: lan}]')).toThrow('Custom listeners');
  expect(() => managedConfig('tunnels: [[tcp, "0.0.0.0:2053", "127.0.0.1:2053"]]')).toThrow('Custom tunnels');
});

test('validates a download before reading just the expected ZIP entry', async () => {
  const zip = await new Bun.Archive({ 'mihomo-windows-amd64.exe': 'MZfixture', 'ignored.txt': 'ignore' }, { format: 'zip' }).bytes();
  const digest = new Bun.CryptoHasher('sha256').update(zip).digest('hex');
  const fetcher = (async () => new Response(zip)) as typeof fetch;
  const verified = await downloadVerified('https://example.invalid/core.zip', digest, fetcher);
  expect(new TextDecoder().decode(await exeFromZip(verified))).toBe('MZfixture');
  await expect(downloadVerified('https://example.invalid/core.zip', '0'.repeat(64), fetcher)).rejects.toThrow('mismatch');
  await expect(exeFromZip(await new Bun.Archive({ 'nested/mihomo.exe': 'MZfixture' }, { format: 'zip' }).bytes())).rejects.toThrow('at the root');
});

test('persistence replaces the private state, preserving absence before creation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vm-foundation-'));
  try {
    const { settings } = dataPaths(root);
    expect(await readJSON(settings)).toBeUndefined();
    await atomicWrite(settings, '{"enabled":false}');
    await atomicWrite(settings, '{"enabled":true}');
    expect(await readJSON(settings)).toEqual({ enabled: true });
  } finally { await rm(join(root, 'settings.json'), { force: true }); await rmdir(root); }
});

test('healthy slow transfer may outlast the idle limit but a stalled transfer is canceled', async () => {
  const chunk = new TextEncoder().encode('x');
  const digest = new Bun.CryptoHasher('sha256').update('xxxxxx').digest('hex');
  const slow = (async (_: RequestInfo | URL, init?: RequestInit) => {
    let count = 0;
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) { init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true }); },
      async pull(stream) {
        await Bun.sleep(40);
        if (init?.signal?.aborted) return;
        if (count++ === 6) stream.close(); else stream.enqueue(chunk);
      },
    }));
  }) as typeof fetch;
  expect(new TextDecoder().decode(await downloadVerified('https://example.invalid/core.zip', digest, slow, { idleMs: 150, totalMs: 2000 }))).toBe('xxxxxx');
  const stalled = (async (_: RequestInfo | URL, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
    start(stream) { init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true }); },
  }))) as typeof fetch;
  await expect(downloadVerified('https://example.invalid/core.zip', digest, stalled, { idleMs: 40, totalMs: 1000 })).rejects.toThrow('stalled');
});
