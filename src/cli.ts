import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import page from './ui/index.html';
import { loadSettings, loopback, saveSettings, type Settings } from './config';
import { MihomoProcess, prepareConfig, stopOrphan, webPort, webUrl } from './core';
import { atomicWrite, dataPaths, fileExists, readJSON, type Paths } from './paths';
import { ProxyLease } from './proxy';
import { NodeSelections } from './selections';
import { CoreService, errorText } from './service';
import { windowsProxy } from './windows';
import { applyQueuedGeo, assetsStatus, backupGeo, localDirectory, queueGeo, queueProfile, stageProfile } from './assets';
import { apiHandler } from './web';

interface Instance { id: string; pid: number; token: string }
interface Options { source?: string; core?: string; noProxy?: boolean }
const usage = `visual-mihomo 0.1.0 (Windows)
  visual-mihomo
  visual-mihomo setup --config <yaml> [--core <exe>] [--no-system-proxy]
  visual-mihomo status
  visual-mihomo stop
  visual-mihomo recover
  visual-mihomo paths`;

function options(args: string[]) {
  const result: Options = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--no-system-proxy') result.noProxy = true;
    else if (arg === '--config' || arg === '--core') {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      result[arg === '--config' ? 'source' : 'core'] = resolve(value);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return result;
}

const lock = () => Bun.listen({ hostname: loopback, port: webPort, socket: { data(socket) { socket.end(); } } });
const guardPath = (paths: Paths, id: string) => join(paths.state, `watch-${id}`);
function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function proxyLease(paths: Paths) { return new ProxyLease(paths.proxyJournal, windowsProxy); }

async function recover(paths: Paths) {
  await proxyLease(paths).restore();
  await stopOrphan(paths);
  await rm(paths.stateFile, { force: true });
}

async function watch(paths: Paths, id: string, pid: number) {
  if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid watchdog identity');
  const signal = guardPath(paths, id);
  if ((await readJSON<Instance>(paths.stateFile))?.id !== id) return;
  await atomicWrite(signal, String(process.pid));
  try {
    while (alive(pid)) {
      await Bun.sleep(1000);
      if ((await readJSON<Instance>(paths.stateFile))?.id !== id) return;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      if ((await readJSON<Instance>(paths.stateFile))?.id !== id) return;
      let reservation;
      try { reservation = lock(); }
      catch { await Bun.sleep(1000); continue; }
      try {
        if ((await readJSON<Instance>(paths.stateFile))?.id === id) await recover(paths);
      } finally { reservation.stop(true); }
      return;
    }
  } finally { await rm(signal, { force: true }); }
}

async function launchWatch(paths: Paths, instance: Instance) {
  const bun = /^bun(?:\.exe)?$/i.test(basename(process.execPath));
  const proc = spawn(process.execPath, [...(bun ? [process.argv[1]!] : []), '_watch', instance.id, String(instance.pid)], {
    detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, VISUAL_MIHOMO_DATA: paths.root },
  });
  let error = false;
  proc.on('error', () => { error = true; });
  proc.unref();
  const signal = guardPath(paths, instance.id);
  for (let attempt = 0; attempt < 35 && !error; attempt++) {
    if (proc.pid && await fileExists(signal) && alive(proc.pid)) return proc.pid;
    await Bun.sleep(100);
  }
  return undefined;
}

function event(message: string, warning = false) {
  (warning ? console.warn : console.log)(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);
}

function panelLink() {
  console.log(`面板地址（支持的终端中按 Ctrl 并单击）： ${webUrl}/`);
}

async function instanceRequest(paths: Paths, path: string, method = 'GET') {
  const state = await readJSON<Instance>(paths.stateFile);
  if (!state?.token || !alive(state.pid)) throw new Error('No running visual-mihomo instance');
  return fetch(webUrl + path, { method, headers: { 'X-Visual-Control': state.token }, proxy: false, redirect: 'error', signal: AbortSignal.timeout(method === 'POST' ? 90_000 : 2500) });
}

async function persistConfig(paths: Paths, settings: Settings, localCore?: string) {
  const config = await prepareConfig(paths, settings.source, localCore);
  await atomicWrite(paths.config, config.yaml);
  await saveSettings(paths, settings);
  return config;
}

async function web(paths: Paths) {
  const instance = { id: crypto.randomUUID(), pid: process.pid, token: crypto.randomUUID() };
  let settings: Settings | undefined;
  let selectionWarning = '';
  const selections = new NodeSelections(paths.selections);
  const restoreSelections = async () => {
    if (!settings) return;
    try {
      const failed = await selections.restore(settings.source);
      selectionWarning = failed ? `${failed} 个节点选择未能恢复。` : '';
    } catch (error) { selectionWarning = `无法恢复节点选择：${errorText(error)}`; }
  };
  const engine = new MihomoProcess(paths, restoreSelections);
  const lease = proxyLease(paths);
  let guardian: number | undefined;
  const service = new CoreService(engine, lease, () => guardian !== undefined && alive(guardian), Bun.sleep, event);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;
  let streams = new AbortController();
  const shutdown = () => closing ??= service.serial(async () => {
    event('正在停止服务并恢复 Windows 系统代理。');
    streams.abort();
    try { await service.stop(); }
    catch (error) { streams = new AbortController(); closing = undefined; throw error; }
    if (heartbeat) clearInterval(heartbeat);
    await rm(paths.stateFile, { force: true });
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    event('服务已停止，Windows 系统代理已恢复。');
    setTimeout(() => server.stop(true), 350);
  });
  const handler = apiHandler({
    instance, service, shutdown,
    streamSignal: () => streams.signal,
    assetsStatus: () => assetsStatus(paths, settings?.source),
    stageProfile: source => service.serial(() => stageProfile(paths, source)),
    async queueProfile(id) {
      await service.serial(() => queueProfile(paths, id));
      event('已安排在下次启动时使用导入的订阅配置。');
    },
    backupGeo: directory => service.serial(async () => backupGeo(paths, await localDirectory(directory))),
    async queueGeo(directory) {
      const result = await service.serial(async () => queueGeo(paths, await localDirectory(directory)));
      event('GEO 备份校验通过，已安排在下次启动时恢复。');
      return result;
    },
    selectionWarning: () => selectionWarning,
    async select(group, node) {
      await service.serial(async () => {
        if (!settings || service.phase !== 'running') throw new Error('Mihomo 尚未就绪。');
        await selections.choose(settings.source, group, node);
      });
    },
    async setProxy(enabled) {
      await service.serial(async () => {
        await service.setProxy(enabled);
        const persisted = await loadSettings(paths);
        if (persisted) await saveSettings(paths, { ...persisted, systemProxy: enabled });
        if (settings) settings = { ...settings, systemProxy: enabled };
        event(enabled ? 'Windows 系统代理已开启。' : 'Windows 系统代理已关闭。');
      });
    },
    async reload() {
      await service.serial(async () => {
        if (!settings || service.phase !== 'running' || !service.config) throw new Error('Mihomo 尚未就绪。');
        const previous = service.config;
        const candidate = await prepareConfig(paths, settings.source);
        if (previous.proxyPort !== candidate.proxyPort || previous.ports.join(',') !== candidate.ports.join(',')) throw new Error('监听端口已更改。请先停止，再运行 visual-mihomo。');
        await engine.reload(candidate);
        try { await atomicWrite(paths.config, candidate.yaml); }
        catch (error) { await engine.reload(previous).catch(() => {}); throw error; }
        service.config = candidate;
        await restoreSelections();
        event('配置已重载。');
      });
    },
  });
  let accepting = false;
  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({ hostname: loopback, port: webPort, idleTimeout: 0, maxRequestBodySize: 16 * 1024 * 1024, routes: { '/': page }, fetch: request => accepting ? handler(request) : new Response('正在启动', { status: 503 }) });
  } catch (error) {
    const reply = await instanceRequest(paths, '/api/instance').catch(() => undefined);
    if (!reply?.ok) throw new Error(`Cannot listen on ${webUrl}; port is unavailable`, { cause: error });
    await reply.body?.cancel();
    event('服务已在运行。');
    panelLink();
    return;
  }
  // The server holds the same exclusive loopback port as setup and emergency recovery.
  try { await recover(paths); await atomicWrite(paths.stateFile, JSON.stringify(instance)); }
  catch (error) { server.stop(true); throw error; }
  accepting = true;
  const onSignal = () => void shutdown().catch(error => event(`停止失败：${errorText(error)}`, true));
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  event('本机 Web 面板已监听；按 Ctrl+C 停止服务。');
  panelLink();
  try {
    await service.serial(async () => {
      guardian = await launchWatch(paths, instance);
      const restoredGeo = await applyQueuedGeo(paths);
      if (restoredGeo.length) event(`已恢复 GEO 数据：${restoredGeo.join('、')}`);
      settings = await loadSettings(paths);
      if (!settings) throw new Error('尚未导入配置。请在「配置与备份」中导入，或停止后运行 visual-mihomo setup --config <配置文件>。');
      event('正在准备配置并启动 Mihomo 核心。');
      service.phase = 'starting';
      const candidate = await persistConfig(paths, settings);
      await service.boot(candidate, settings.systemProxy);
    });
  } catch (error) {
    if (service.phase === 'starting') service.phase = 'failed';
    service.coreError = errorText(error);
    event(service.coreError, true);
  }
  if (service.phase !== 'stopped') heartbeat = setInterval(() => { void service.heartbeat().catch(error => event(errorText(error), true)); }, 30_000);
}

async function main(args: string[]) {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h') { console.log(usage); return; }
  if (command === '--version') { console.log('0.1.0'); return; }
  if (process.platform !== 'win32') throw new Error('Windows is the only supported platform');
  const paths = dataPaths();
  if (command === '_watch') { await watch(paths, rest[0] ?? '', Number(rest[1])); return; }
  if (command === 'paths' && !rest.length) { console.log(JSON.stringify(paths, null, 2)); return; }
  if (!command) { await web(paths); return; }
  if (command === 'setup' || command === 'recover') {
    const opts = options(rest);
    if (command === 'recover' && rest.length) throw new Error('recover takes no options');
    if (command === 'setup' && !opts.source) throw new Error('setup requires --config <yaml>');
    let reservation;
    try { reservation = lock(); }
    catch { throw new Error('Stop the running instance before setup or recovery'); }
    try {
      await recover(paths);
      if (opts.source) await persistConfig(paths, { source: opts.source, systemProxy: !opts.noProxy }, opts.core);
    } finally { reservation.stop(true); }
    console.log(command === 'setup' ? 'Configuration ready. Run visual-mihomo.' : 'Recovery complete.');
    return;
  }
  if ((command === 'status' || command === 'stop') && !rest.length) {
    const response = await instanceRequest(paths, command === 'stop' ? '/api/stop' : '/api/status', command === 'stop' ? 'POST' : 'GET');
    const result = await response.json() as { error?: string };
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error('Unknown command. Run visual-mihomo --help.');
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(errorText(error)); process.exitCode = 1; }
