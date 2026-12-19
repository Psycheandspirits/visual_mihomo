import { mkdir, open, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { controller, controllerPort, importGeo, loopback, sourceConfig, type managedConfig } from './config';
import { ensureCore, ensureGeo } from './download';
import { atomicWrite, readJSON, type Paths } from './paths';
import { runPowerShell } from './windows';

export type Prepared = ReturnType<typeof managedConfig>;
const netstatPath = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'netstat.exe');
const recordPath = (paths: Paths) => join(paths.state, 'core.json');
export const webPort = 8910;
export const webUrl = `http://${loopback}:${webPort}`;

function childEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^CLASH_|^SAFE_PATHS$/i.test(key))) as Record<string, string>;
}

export function coreFetch(path: string, options: RequestInit = {}) {
  return fetch(controller + path, { ...options, proxy: false, redirect: 'error' });
}

async function versionOk() {
  try {
    const result = await coreFetch('/version', { signal: AbortSignal.timeout(1500) });
    return result.ok && typeof (await result.json() as { version?: unknown }).version === 'string';
  } catch { return false; }
}

function tcpReady(port: number): Promise<boolean> {
  return new Promise(resolveReady => {
    const socket = createConnection(port, loopback);
    function finish(ok: boolean) { socket.destroy(); resolveReady(ok); }
    socket.setTimeout(700, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

async function listeningOwners() {
  const process = Bun.spawn([netstatPath(), '-ano', '-p', 'TCP'], { stdout: 'pipe', stderr: 'ignore', windowsHide: true, signal: AbortSignal.timeout(3500) });
  const [code, text] = await Promise.all([process.exited, process.stdout.text()]);
  if (code !== 0) throw new Error('Could not identify Windows TCP listeners');
  const result = new Map<number, Set<number>>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/i.exec(line);
    if (!match) continue;
    const port = Number(match[1]);
    const owners = result.get(port) ?? new Set<number>();
    owners.add(Number(match[2]));
    result.set(port, owners);
  }
  return result;
}

interface Identity { pid: number; path: string; started: string }
const identityScript = String.raw`
$p = Get-Process -Id ([int]$request.pid) -ErrorAction SilentlyContinue
if (!$p -or $p.HasExited) { 'null'; exit }
ConvertTo-Json -InputObject @{pid=$p.Id;path=$p.Path;started=$p.StartTime.ToUniversalTime().Ticks.ToString()} -Compress
`;
const killScript = String.raw`
$p = Get-Process -Id ([int]$request.pid) -ErrorAction SilentlyContinue
if (!$p -or $p.HasExited) { 'false'; exit }
if ($p.Path -ine $request.path -or $p.StartTime.ToUniversalTime().Ticks.ToString() -ne $request.started) { 'false'; exit }
$p.Kill()
if (!$p.WaitForExit(4000)) { throw 'VM: Could not stop the owned Mihomo process' }
'true'
`;

export async function stopOrphan(paths: Paths) {
  const path = recordPath(paths);
  const record = await readJSON<Identity>(path);
  if (!record) return;
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.path !== 'string' || resolve(record.path).toLowerCase() !== resolve(paths.core).toLowerCase() || !/^\d+$/.test(record.started)) throw new Error('Invalid Mihomo process record');
  await runPowerShell<boolean>(killScript, record);
  await rm(path, { force: true });
}

export async function prepareConfig(paths: Paths, source: string, localCore?: string) {
  const candidate = await sourceConfig(source);
  if (candidate.ports.includes(webPort)) throw new Error(`Mihomo configuration conflicts with Web UI port ${webPort}`);
  await ensureCore(paths, localCore);
  await importGeo(paths, source, candidate.geo);
  await ensureGeo(paths, candidate.geo);
  const staged = join(paths.runtime, `config-${crypto.randomUUID()}.tmp`);
  try {
    await atomicWrite(staged, candidate.yaml);
    const child = Bun.spawn([paths.core, '-d', paths.runtime, '-f', staged, '-t'], {
      cwd: paths.runtime, env: childEnv(), stdout: 'pipe', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(30_000),
    });
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    if (code !== 0) {
      if (process.env.VISUAL_MIHOMO_DEBUG === '1') console.error(out + err);
      throw new Error('Mihomo rejected the generated configuration; set VISUAL_MIHOMO_DEBUG=1 to see private diagnostics');
    }
  } finally { await rm(staged, { force: true }); }
  return candidate;
}

export interface CoreEngine {
  start(config: Prepared): Promise<void>;
  stop(): Promise<void>;
  health(config: Prepared): Promise<boolean>;
  reload(config: Prepared): Promise<void>;
}

export class MihomoProcess implements CoreEngine {
  private child?: Bun.Subprocess;
  constructor(private paths: Paths, private onReady?: () => Promise<void>) {}

  async start(config: Prepared) {
    const previousOwners = await listeningOwners();
    const occupied = config.ports.find(port => previousOwners.has(port));
    if (occupied) throw new Error(`Port ${occupied} is already in use; no other process was stopped`);
    await mkdir(dirname(this.paths.log), { recursive: true });
    const log = await open(this.paths.log, 'w');
    try {
      this.child = Bun.spawn([this.paths.core, '-d', this.paths.runtime, '-f', this.paths.config], {
        cwd: this.paths.runtime, env: childEnv(), stdout: log.fd, stderr: log.fd, windowsHide: true,
      });
    } finally { await log.close(); }
    const child = this.child!;
    const identity = await runPowerShell<Identity | null>(identityScript, { pid: child.pid });
    if (!identity || typeof identity.path !== 'string' || resolve(identity.path).toLowerCase() !== resolve(this.paths.core).toLowerCase()) throw new Error('Could not confirm the Mihomo child process');
    await atomicWrite(recordPath(this.paths), JSON.stringify(identity));
    const deadline = Date.now() + 15_000;
    while (child.exitCode === null && Date.now() < deadline) {
      if (await this.health(config)) {
        const owners = await listeningOwners();
        if ([controllerPort, config.proxyPort].every(port => owners.get(port)?.has(child.pid))) { await this.onReady?.(); return; }
      }
      await Bun.sleep(300);
    }
    throw new Error('Mihomo did not open its own proxy and controller; see the Mihomo log');
  }

  async health(config: Prepared) {
    if (!this.child || this.child.exitCode !== null) return false;
    const [api, port] = await Promise.all([versionOk(), tcpReady(config.proxyPort)]);
    return api && port && this.child.exitCode === null;
  }

  async stop() {
    if (this.child) {
      if (this.child.exitCode === null) this.child.kill();
      await this.child.exited;
      this.child = undefined;
    }
    await rm(recordPath(this.paths), { force: true });
  }

  async reload(config: Prepared) {
    const response = await coreFetch('/configs?force=true', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payload: config.yaml }), signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Mihomo rejected config reload (HTTP ${response.status})`);
  }
}
