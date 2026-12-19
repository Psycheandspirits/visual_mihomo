import { join } from 'node:path';
import { atomicWrite, fileExists, type Paths } from './paths';

const coreTag = 'v1.19.34';
const cores: Record<string, { name: string; sha: string }> = {
  x64: { name: `mihomo-windows-amd64-compatible-${coreTag}.zip`, sha: 'cd6738d4648cc1a5f48049a1343b697ab510889d648f045c5c780fc1ab443a79' },
  arm64: { name: `mihomo-windows-arm64-${coreTag}.zip`, sha: '076cb04a21377675bcf009b8d1dd83006ce2464aa537e37bce1faf6d3504f554' },
};
const githubApi = 'https://api.github.com/repos';
const geoRelease = `${githubApi}/MetaCubeX/meta-rules-dat/releases/tags/latest`;
const maxSize = 96 * 1024 * 1024;

interface DownloadOptions {
  idleMs?: number;
  totalMs?: number;
  onProgress?: (bytes: number) => void;
}

export async function downloadVerified(url: string, sha: string, fetcher: typeof fetch = fetch, options: DownloadOptions = {}) {
  if (!/^[a-f0-9]{64}$/i.test(sha)) throw new Error('Release SHA-256 missing or invalid');
  const idle = new AbortController();
  const signal = AbortSignal.any([idle.signal, AbortSignal.timeout(options.totalMs ?? 20 * 60_000)]);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function resetDeadline() {
    clearTimeout(deadline);
    deadline = setTimeout(() => idle.abort(new Error('Release download stalled')), options.idleMs ?? 30_000);
  }
  resetDeadline();
  try {
    const response = await fetcher(url, { signal, headers: { 'User-Agent': 'visual-mihomo' } });
    if (!response.ok || !response.body) throw new Error(`Release download failed: HTTP ${response.status}`);
    resetDeadline();
    const hash = new Bun.CryptoHasher('sha256');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        if (!value.byteLength) continue;
        resetDeadline();
        size += value.byteLength;
        if (size > maxSize) throw new Error('Release download too large');
        chunks.push(value);
        hash.update(value);
        options.onProgress?.(size);
      }
    } finally { await reader.cancel().catch(() => {}); }
    if (!size || hash.digest('hex') !== sha.toLowerCase()) throw new Error('Release SHA-256 mismatch');
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
  } catch (error) {
    if (signal.aborted && idle.signal.aborted) throw idle.signal.reason;
    if (signal.aborted) throw new Error('Release download exceeded the total time limit');
    throw error;
  } finally { clearTimeout(deadline); }
}

function progress(name: string): DownloadOptions {
  console.log(`Downloading ${name}...`);
  let last = Date.now();
  return { onProgress(bytes) {
    const now = Date.now();
    if (now - last < 10_000) return;
    last = now;
    console.log(`  ${name}: ${(bytes / (1024 * 1024)).toFixed(1)} MiB received`);
  } };
}

export async function exeFromZip(bytes: Uint8Array) {
  const files = [...await new Bun.Archive(bytes).files()];
  const executables = files.filter(([name]) => /^mihomo(?:-[\w.-]+)?\.exe$/i.test(name));
  if (executables.length !== 1) throw new Error('Expected one Mihomo executable at the root of the release ZIP');
  const file = executables[0]![1];
  if (file.size > maxSize) throw new Error('Mihomo executable too large');
  const exe = new Uint8Array(await file.arrayBuffer());
  if (exe[0] !== 0x4d || exe[1] !== 0x5a) throw new Error('Mihomo release has no Windows executable');
  return exe;
}

export async function ensureCore(paths: Paths, local?: string) {
  if (await fileExists(paths.core)) return;
  if (local) {
    const file = Bun.file(local);
    if (!(await fileExists(local)) || !file.size || file.size > maxSize) throw new Error('Invalid local Mihomo executable');
    const exe = await file.bytes();
    if (exe[0] !== 0x4d || exe[1] !== 0x5a) throw new Error('Invalid local Windows executable');
    await atomicWrite(paths.core, exe);
    return;
  }
  const core = cores[process.arch];
  if (!core) throw new Error('No Mihomo Windows release for this CPU architecture');
  const url = `https://github.com/MetaCubeX/mihomo/releases/download/${coreTag}/${core.name}`;
  await atomicWrite(paths.core, await exeFromZip(await downloadVerified(url, core.sha, fetch, progress(core.name))));
}

interface Asset { name: string; browser_download_url: string; digest?: string }
export async function ensureGeo(paths: Paths, names: string[]) {
  const missing: string[] = [];
  for (const name of names) if (!(await fileExists(join(paths.runtime, name)))) missing.push(name);
  if (!missing.length) return;
  const response = await fetch(geoRelease, { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'visual-mihomo' } });
  if (!response.ok) throw new Error(`Geo release metadata failed: HTTP ${response.status}`);
  const { assets } = await response.json() as { assets?: Asset[] };
  for (const name of missing) {
    const upstreamName = name === 'ASN.mmdb' ? 'GeoLite2-ASN.mmdb' : name;
    const expectedUrl = `https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/${upstreamName}`;
    const asset = assets?.find(asset => asset.name === upstreamName && asset.browser_download_url === expectedUrl);
    if (!asset?.digest?.startsWith('sha256:')) throw new Error(`No verified Geo release asset: ${name}`);
    await atomicWrite(join(paths.runtime, name), await downloadVerified(expectedUrl, asset.digest.slice(7), fetch, progress(name)));
  }
}
