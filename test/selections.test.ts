import { expect, test } from 'bun:test';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeSelections, type GroupChoice } from '../src/selections';
import { readJSON } from '../src/paths';

test('replays saved choices per profile after a new instance, ignoring removed entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'visual-selection-'));
  const file = join(dir, 'selections.json');
  const groups: Record<string, GroupChoice> = { '测试组': { type: 'Selector', all: ['默认', '备用'], now: '默认' }, auto: {type:'URLTest', all:['默认','备用'], now:'备用', fixed:''} };
  const applied: string[][] = [];
  const fake = { groups: async () => groups, apply: async (group: string, node: string) => { applied.push([group, node]); } };
  const first = join(dir, 'profile-a.yml');
  const second = join(dir, 'profile-b.yml');
  try {
    const selections = new NodeSelections(file, fake);
    await selections.choose(first, '测试组', '备用');
    await selections.choose(first, 'auto', '备用');
    await selections.choose(second, '测试组', '默认');
    const fresh = new NodeSelections(file, fake);
    applied.length = 0;
    expect(await fresh.restore(second)).toBe(0);
    expect(applied).toEqual([]);
    expect(await fresh.restore(first)).toBe(0);
    expect(applied).toEqual([['测试组', '备用'], ['auto', '备用']]);
    applied.length = 0;
    groups['测试组']!.all = ['默认'];
    groups.auto!.fixed = '备用';
    expect(await fresh.restore(first)).toBe(0);
    expect(applied).toEqual([]);
    expect(await readJSON(file)).toMatchObject({ version: 1, profiles: [{entries:[['测试组','备用'], ['auto','备用']]}, {entries:[['测试组','默认']]}] });
  } finally { await rm(file, { force: true }); await rmdir(dir); }
});

test('does not acknowledge or overwrite a saved choice when the core rejects a change', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'visual-selection-'));
  const file = join(dir, 'selections.json');
  const profile = join(dir, 'profile.yml');
  let rejected = false;
  const store = new NodeSelections(file, {
    groups: async () => ({ group: {type:'Selector', all:['A','B']} }),
    apply: async () => { if (rejected) throw new Error('core rejected'); },
  });
  try {
    await store.choose(profile, 'group', 'A');
    rejected = true;
    await expect(store.choose(profile, 'group', 'B')).rejects.toThrow('core rejected');
    expect(await readJSON(file)).toMatchObject({ profiles: [{entries: [['group','A']]}] });
  } finally { await rm(file, { force: true }); await rmdir(dir); }
});
