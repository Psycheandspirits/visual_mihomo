import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyQueuedGeo, backupGeo, publicIpv4, queueGeo, stageProfile } from '../src/assets';
import { dataPaths } from '../src/paths';

test('GEO restore requires an intact backup and replaces files only at next start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vm-geo-test-'));
  const paths = dataPaths(join(root, 'app'));
  await mkdir(paths.runtime, { recursive: true });
  try {
    const geo = join(paths.runtime, 'geosite.dat');
    const unrelated = join(paths.runtime, 'cache.db');
    await Bun.write(geo, 'backup payload');
    await Bun.write(unrelated, 'keep');
    const good = await backupGeo(paths, root);
    const bad = await backupGeo(paths, root);
    expect(good.directory).not.toBe(bad.directory);
    expect(good.files).toEqual(['geosite.dat']);
    await Bun.write(geo, 'active payload');
    await Bun.write(join(bad.directory, 'geosite.dat'), 'corrupted file');
    await expect(queueGeo(paths, bad.directory)).rejects.toThrow('校验失败');
    expect(await applyQueuedGeo(paths)).toEqual([]);
    expect(await Bun.file(geo).text()).toBe('active payload');
    expect((await queueGeo(paths, good.directory)).files).toEqual(['geosite.dat']);
    expect(await Bun.file(geo).text()).toBe('active payload');
    expect(await applyQueuedGeo(paths)).toEqual(['geosite.dat']);
    expect(await Bun.file(geo).text()).toBe('backup payload');
    expect(await Bun.file(unrelated).text()).toBe('keep');
    expect(await applyQueuedGeo(paths)).toEqual([]);
  } finally { await rm(root, { recursive: true }); }
});

test('only public IPv4 and complete profiles qualify for import', async () => {
  expect(['127.0.0.1','169.254.169.254','10.0.0.1','192.168.1.1','100.64.0.1','::1','224.0.0.1'].some(publicIpv4)).toBe(false);
  expect(publicIpv4('8.8.4.4')).toBe(true);
  const root = await mkdtemp(join(tmpdir(), 'vm-profile-test-'));
  const paths = dataPaths(root);
  try {
    await expect(stageProfile(paths, { url: 'http://public.example/config' })).rejects.toThrow('HTTPS');
    await expect(stageProfile(paths, { name: 'invalid.yaml', bytes: new TextEncoder().encode('vmess://abc') })).rejects.toThrow('完整');
    expect(await Bun.file(paths.settings).exists()).toBe(false);
  } finally { await rm(root, { recursive: true }); }
});
