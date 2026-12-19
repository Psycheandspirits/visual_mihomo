import { rm } from 'node:fs/promises';
import { atomicWrite, readJSON } from './paths';

export type RegistryValue = { kind: 'DWord' | 'String' | 'ExpandString' | 'Binary'; data: string | number } | null;
export interface ProxySnapshot {
  flags: number;
  values: Record<'ProxyEnable' | 'ProxyServer' | 'ProxyOverride' | 'AutoConfigURL' | 'AutoDetect', RegistryValue>;
  connections: Record<'DefaultConnectionSettings' | 'SavedLegacySettings', RegistryValue>;
}
export interface Target { server: string; bypass: string }
export interface ProxyBackend {
  read(): Promise<ProxySnapshot>;
  inject(expected: ProxySnapshot, target: Target): Promise<ProxySnapshot>;
  restore(expected: ProxySnapshot, before: ProxySnapshot): Promise<ProxySnapshot>;
}
interface Journal { version: 1; before: ProxySnapshot; target: Target; applied?: ProxySnapshot }

// WinINet can bump the serialized connection edit counter without changing settings.
function stable(snapshot: ProxySnapshot) {
  const connections = Object.fromEntries(Object.entries(snapshot.connections).sort().map(([key, value]) => {
    if (value?.kind !== 'Binary') return [key, value];
    const bytes = Buffer.from(String(value.data), 'base64');
    if (bytes.length >= 8) bytes.fill(0, 4, 8);
    return [key, { kind: 'Binary', data: bytes.toString('base64') }];
  }));
  return JSON.stringify([snapshot.flags & 15, Object.entries(snapshot.values).sort(), connections]);
}
export function sameProxy(a: ProxySnapshot, b: ProxySnapshot) { return stable(a) === stable(b); }
function isTarget(snapshot: ProxySnapshot, target: Target) {
  return (snapshot.flags & 14) === 2 && snapshot.values.ProxyEnable?.data === 1 &&
    snapshot.values.ProxyServer?.data === target.server && snapshot.values.ProxyOverride?.data === target.bypass &&
    !snapshot.values.AutoConfigURL?.data;
}
function conflict() { return new Error('Windows proxy was changed externally. Recovery record kept; no settings overwritten.'); }

export class ProxyLease {
  constructor(private journal: string, private backend: ProxyBackend) {}
  private async read() {
    const journal = await readJSON<Journal>(this.journal);
    if (journal && (journal.version !== 1 || !journal.before?.values || !journal.before.connections || !/^127\.0\.0\.1:\d+$/.test(journal.target?.server) || typeof journal.target?.bypass !== 'string')) throw new Error('Invalid proxy recovery record');
    return journal;
  }
  private write(journal: Journal) { return atomicWrite(this.journal, JSON.stringify(journal)); }

  async enable(target: Target) {
    const current = await this.backend.read();
    const existing = await this.read();
    if (existing && (existing.target.server !== target.server || existing.target.bypass !== target.bypass)) throw conflict();
    if (existing?.applied && sameProxy(current, existing.applied)) return;
    if (existing && !sameProxy(current, existing.before)) throw conflict();
    if (!existing && isTarget(current, target)) throw new Error('System proxy already points to this port without a recovery record; it was not taken over');
    const journal: Journal = { version: 1, before: existing?.before ?? current, target };
    await this.write(journal);
    try {
      const applied = await this.backend.inject(current, target);
      if (!isTarget(applied, target)) throw new Error('Windows proxy readback did not confirm injection');
      await this.write({ ...journal, applied });
    } catch (error) {
      try { await this.restore(); }
      catch { throw new Error('Proxy injection did not complete; automatic recovery could not be confirmed. Run visual-mihomo recover.', { cause: error }); }
      throw error;
    }
  }

  async restore(): Promise<boolean> {
    const journal = await this.read();
    if (!journal) return false;
    const current = await this.backend.read();
    if (!sameProxy(current, journal.before)) {
      if (journal.applied ? !sameProxy(current, journal.applied) : !isTarget(current, journal.target)) throw conflict();
      const restored = await this.backend.restore(current, journal.before);
      if (!sameProxy(restored, journal.before)) throw new Error('Windows proxy restoration could not be verified; recovery record kept');
    }
    await rm(this.journal, { force: true });
    return true;
  }
}
