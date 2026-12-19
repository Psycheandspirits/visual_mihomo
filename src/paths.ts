import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export function dataPaths(override = process.env.VISUAL_MIHOMO_DATA) {
  if (override && !isAbsolute(override)) throw new Error('VISUAL_MIHOMO_DATA must be an absolute path');
  const root = resolve(override || join(homedir(), '.visual-mihomo'));
  const runtime = join(root, 'runtime');
  const state = join(root, 'state');
  return {
    root, runtime, state,
    core: join(root, 'bin', 'mihomo.exe'),
    config: join(runtime, 'config.yaml'),
    settings: join(root, 'settings.json'),
    selections: join(root, 'selections.json'),
    stateFile: join(state, 'service.json'),
    proxyJournal: join(state, 'system-proxy.json'),
    log: join(root, 'logs', 'mihomo.log'),
  };
}
export type Paths = ReturnType<typeof dataPaths>;

export async function fileExists(path: string) {
  try { return (await stat(path)).isFile(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

export async function atomicWrite(path: string, contents: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(contents, typeof contents === 'string' ? 'utf8' : undefined); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

export async function readJSON<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await Bun.file(path).text()) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
