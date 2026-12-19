import { lookup } from 'node:dns/promises';
import { lstat, mkdir, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { get } from 'node:https';
import { isIPv4 } from 'node:net';
import { dirname, join } from 'node:path';
import { checkServerIdentity } from 'node:tls';
import { loadSettings, saveSettings } from './config';
import { prepareConfig } from './core';
import { atomicWrite, readJSON, type Paths } from './paths';

export const maxProfile = 16 * 1024 * 1024;
const maxGeo = 64 * 1024 * 1024;
const geoFiles = ['geoip.metadb', 'geoip.dat', 'geosite.dat', 'ASN.mmdb'] as const;
type GeoName = typeof geoFiles[number];
interface GeoEntry { name: GeoName; size: number; sha256: string }
interface GeoManifest { version: 1; files: GeoEntry[] }
interface Imported { id: string; name: string }
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
const imports = (paths: Paths) => join(paths.root, 'imports');
const importPath = (paths: Paths, id: string) => join(imports(paths), `${id}.yaml`);
const profileMarker = (paths: Paths) => join(imports(paths), 'latest.json');
const geoMarker = (paths: Paths) => join(paths.root, 'geo-restore.json');
const geoStage = (paths: Paths, id: string) => join(paths.root, 'geo-restore', id);

export function publicIpv4(address: string) {
  if (!isIPv4(address)) return false;
  const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

async function fetchSubscription(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('请输入有效的 HTTPS 订阅链接。'); }
  const signal = AbortSignal.timeout(30_000);
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.hostname.includes('.') || url.hostname.endsWith('.localhost')) {
      throw new Error('订阅只支持公共 HTTPS 地址（默认端口，不使用 URL 用户名或密码）。');
    }
    try {
      const { address } = await lookup(url.hostname, { family: 4 });
      signal.throwIfAborted();
      if (!publicIpv4(address)) throw new Error('unavailable address');
      // Dial the address we checked, but authenticate TLS for the original HTTPS host.
      const response = await getResponse(url, address, signal);
      if (typeof response === 'string') { url = new URL(response, url); continue; }
      return response;
    } catch { throw new Error('无法下载订阅：地址不可访问、请求超时，或返回的数据无效。'); }
  }
  throw new Error('订阅重定向次数过多。');
}

function getResponse(url: URL, address: string, signal: AbortSignal): Promise<Uint8Array | string> {
  return new Promise((resolve, reject) => {
    const req = get({ hostname: address, servername: url.hostname, port: 443, path: url.pathname + url.search, agent: false, signal,
      rejectUnauthorized: true, checkServerIdentity: (_name, cert) => checkServerIdentity(url.hostname, cert),
      headers: { Host: url.hostname, 'User-Agent': 'Clash Meta / Visual Mihomo', 'Accept-Encoding': 'identity' } }, response => {
      response.on('error', reject);
      const code = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(code) && response.headers.location) {
        response.destroy(); resolve(response.headers.location); return;
      }
      if (code !== 200 || Number(response.headers['content-length']) > maxProfile) {
        response.destroy(); reject(new Error('invalid response')); return;
      }
      let size = 0;
      const buffers: Uint8Array[] = [];
      response.on('aborted', () => reject(new Error('interrupted response')));
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxProfile) { response.destroy(); reject(new Error('profile too large')); }
        else buffers.push(chunk);
      });
      response.on('end', () => { if (size) resolve(Buffer.concat(buffers, size)); else reject(new Error('empty response')); });
    });
    req.on('error', reject);
  });
}

async function latestProfile(paths: Paths) {
  const profile = await readJSON<Imported>(profileMarker(paths));
  if (profile && (!uuid(profile.id) || typeof profile.name !== 'string')) throw new Error('订阅导入记录无效。');
  return profile;
}

export async function assetsStatus(paths: Paths, activeSource: string | undefined) {
  const profile = await latestProfile(paths);
  const settings = await loadSettings(paths);
  const candidate = profile && importPath(paths, profile.id);
  return {
    profile, profileActive: !!candidate && candidate === activeSource,
    profileQueued: !!candidate && candidate === settings?.source && candidate !== activeSource,
    anotherProfileQueued: !!settings && dirname(settings.source) === imports(paths) && settings.source !== activeSource && settings.source !== candidate,
    geoQueued: !!await readJSON<{ id: string }>(geoMarker(paths)),
  };
}

export async function stageProfile(paths: Paths, source: { url: string } | { name: string; bytes: Uint8Array }) {
  const bytes = 'url' in source ? await fetchSubscription(source.url) : source.bytes;
  if (!bytes.length || bytes.length > maxProfile) throw new Error('配置文件必须非空且不大于 16 MiB。');
  const id = crypto.randomUUID();
  const name = 'url' in source ? '链接订阅' : source.name.slice(0, 140);
  const path = importPath(paths, id);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = Bun.YAML.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !['proxies', 'proxy-providers', 'proxy-groups', 'rules', 'rule-providers'].some(key => Object.hasOwn(parsed, key))) throw new Error('not a full profile');
    await atomicWrite(path, text);
    await prepareConfig(paths, path);
    const profile = { id, name };
    await atomicWrite(profileMarker(paths), JSON.stringify(profile));
    return profile;
  } catch {
    await rm(path, { force: true }).catch(() => {});
    throw new Error('无法导入：请提供完整的 UTF-8 Clash / Mihomo YAML，并检查节点、规则、引用文件及 Geo 数据。原配置未更改。');
  }
}

export async function queueProfile(paths: Paths, id: unknown) {
  if (!uuid(id) || (await latestProfile(paths))?.id !== id || !(await stat(importPath(paths, id))).isFile()) throw new Error('导入记录已更新，请刷新后再试。');
  const previous = await loadSettings(paths);
  await saveSettings(paths, { source: importPath(paths, id), systemProxy: previous?.systemProxy ?? true });
}

export async function localDirectory(input: unknown) {
  if (typeof input !== 'string' || input.length > 1024 || !/^[a-z]:[\\/]/i.test(input) || input.slice(2).includes(':')) throw new Error('请输入已存在的本地绝对目录，例如 D:\\Backups。');
  try {
    const path = await realpath(input);
    if (!/^[a-z]:[\\/]/i.test(path) || !(await stat(path)).isDirectory()) throw new Error('not local directory');
    return path;
  } catch { throw new Error('指定的本地目录不存在或无法访问。'); }
}

async function fileBytes(path: string, limit: number): Promise<Uint8Array | undefined> {
  const info = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || !info.size || info.size > limit) throw new Error('备份包含无效文件或文件超出大小限制。');
  const bytes = await Bun.file(path).bytes();
  if (bytes.length !== info.size) throw new Error('读取期间文件发生变化，请重试。');
  return bytes;
}

async function readBackup(dir: string) {
  const raw = await fileBytes(join(dir, 'geo-manifest.json'), 16 * 1024);
  if (!raw) throw new Error('目录中没有 Visual Mihomo 的 GEO 备份清单。');
  let manifest: GeoManifest;
  try { manifest = JSON.parse(new TextDecoder().decode(raw)); }
  catch { throw new Error('GEO 备份清单损坏。'); }
  if (manifest?.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > geoFiles.length ||
      manifest.files.some(item => !item || !geoFiles.includes(item.name) || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > maxGeo || !/^[a-f0-9]{64}$/.test(item.sha256)) ||
      new Set(manifest.files.map(item => item.name)).size !== manifest.files.length) throw new Error('GEO 备份清单无效。');
  const data = new Map<GeoName, Uint8Array>();
  for (const item of manifest.files) {
    const bytes = await fileBytes(join(dir, item.name), maxGeo);
    if (!bytes || bytes.length !== item.size || sha256(bytes) !== item.sha256) throw new Error(`GEO 文件校验失败：${item.name}。`);
    data.set(item.name, bytes);
  }
  return { manifest, data };
}

export async function backupGeo(paths: Paths, destination: string) {
  const files = new Map<GeoName, Uint8Array>();
  for (const name of geoFiles) {
    const bytes = await fileBytes(join(paths.runtime, name), maxGeo);
    if (bytes) files.set(name, bytes);
  }
  if (!files.size) throw new Error('本机还没有可备份的 GEO 数据。');
  const dir = join(destination, `visual-mihomo-geo-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`);
  await mkdir(dir);
  const manifest: GeoManifest = { version: 1, files: [] };
  try {
    for (const [name, bytes] of files) {
      await atomicWrite(join(dir, name), bytes);
      manifest.files.push({ name, size: bytes.length, sha256: sha256(bytes) });
    }
    await atomicWrite(join(dir, 'geo-manifest.json'), JSON.stringify(manifest, null, 2));
  } catch (error) {
    for (const name of files.keys()) await rm(join(dir, name), { force: true }).catch(() => {});
    await rmdir(dir).catch(() => {});
    throw error;
  }
  return { directory: dir, files: [...files.keys()] };
}

async function cleanupStage(paths: Paths, id: string) {
  if (!uuid(id)) return;
  const dir = geoStage(paths, id);
  for (const name of [...geoFiles, 'geo-manifest.json']) await rm(join(dir, name), { force: true }).catch(() => {});
  await rmdir(dir).catch(() => {});
}

export async function queueGeo(paths: Paths, directory: string) {
  const { manifest, data } = await readBackup(directory);
  const previous = await readJSON<{ id: string }>(geoMarker(paths));
  const id = crypto.randomUUID();
  try {
    for (const [name, bytes] of data) await atomicWrite(join(geoStage(paths, id), name), bytes);
    await atomicWrite(join(geoStage(paths, id), 'geo-manifest.json'), JSON.stringify(manifest));
    await atomicWrite(geoMarker(paths), JSON.stringify({ id }));
  } catch (error) { await cleanupStage(paths, id); throw error; }
  if (previous) await cleanupStage(paths, previous.id);
  return { files: [...data.keys()] };
}

export async function applyQueuedGeo(paths: Paths) {
  const pending = await readJSON<{ id: string }>(geoMarker(paths));
  if (!pending) return [];
  if (!uuid(pending.id)) throw new Error('GEO 恢复记录无效。');
  const { data } = await readBackup(geoStage(paths, pending.id));
  // The marker stays until every file is replaced; retry safely after an interrupted startup.
  for (const [name, bytes] of data) await atomicWrite(join(paths.runtime, name), bytes);
  await rm(geoMarker(paths));
  await cleanupStage(paths, pending.id);
  return [...data.keys()];
}
