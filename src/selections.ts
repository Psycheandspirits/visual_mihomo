import { resolve } from 'node:path';
import { coreFetch } from './core';
import { atomicWrite, readJSON } from './paths';

export interface GroupChoice { type?: string; all?: string[]; now?: string; fixed?: string }
type Groups = Record<string, GroupChoice>;
type Entry = [group: string, node: string];
interface Profile { source: string; entries: Entry[] }
interface FileContents { version: 1; profiles: Profile[] }
interface SelectionControl { groups(): Promise<Groups>; apply(group: string, node: string): Promise<void> }

const manuallySelectable = new Set(['Selector', 'URLTest', 'Fallback']);
const keyFor = (source: string) => resolve(source).toLowerCase();
const validName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && value !== '.' && value !== '..';
function canSelect(groups: Groups, group: string, node: string) {
  const current = Object.hasOwn(groups, group) ? groups[group] : undefined;
  return current && manuallySelectable.has(current.type ?? '') && Array.isArray(current.all) && current.all.includes(node);
}

const control: SelectionControl = {
  async groups() {
    const response = await coreFetch('/proxies', { signal: AbortSignal.timeout(4500) });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`读取代理组失败（HTTP ${response.status}）`); }
    return (await response.json() as { proxies: Groups }).proxies;
  },
  async apply(group, node) {
    const response = await coreFetch(`/proxies/${encodeURIComponent(group)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: node }), signal: AbortSignal.timeout(4500),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Mihomo 拒绝切换节点（HTTP ${response.status}）`);
  },
};

export class NodeSelections {
  constructor(private path: string, private mihomo = control) {}

  private async read(): Promise<FileContents> {
    const file = await readJSON<FileContents>(this.path);
    if (file === undefined) return { version: 1, profiles: [] };
    if (file?.version !== 1 || !Array.isArray(file.profiles) || file.profiles.some(profile => !profile || typeof profile.source !== 'string' || !Array.isArray(profile.entries) || profile.entries.some(entry => !Array.isArray(entry) || entry.length !== 2 || !validName(entry[0]) || !validName(entry[1])))) {
      throw new Error('节点选择记录格式不正确，未覆盖原记录。');
    }
    return file;
  }

  async choose(source: string, group: unknown, node: unknown) {
    if (!validName(group) || !validName(node)) throw new Error('代理组或节点名称无效。');
    const file = await this.read();
    const key = keyFor(source);
    if (!canSelect(await this.mihomo.groups(), group, node)) throw new Error('该代理组不能手动切换，或所选节点已不在组内。');
    await this.mihomo.apply(group, node);
    let profile = file.profiles.find(item => item.source === key);
    if (!profile) { profile = { source: key, entries: [] }; file.profiles.push(profile); }
    profile.entries = profile.entries.filter(entry => entry[0] !== group);
    profile.entries.push([group, node]);
    try { await atomicWrite(this.path, JSON.stringify(file, null, 2)); }
    catch (cause) { throw new Error('节点已切换，但无法保存到磁盘。', { cause }); }
  }

  async restore(source: string): Promise<number> {
    const profile = (await this.read()).profiles.find(item => item.source === keyFor(source));
    if (!profile?.entries.length) return 0;
    const groups = await this.mihomo.groups();
    let failed = 0;
    for (const [group, node] of profile.entries) {
      if (!canSelect(groups, group, node)) continue;
      const current = groups[group]!;
      if ((current.type === 'Selector' ? current.now : current.fixed) === node) continue;
      try { await this.mihomo.apply(group, node); } catch { failed++; }
    }
    return failed;
  }
}
