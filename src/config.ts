import { dirname, join, resolve } from 'node:path';
import { atomicWrite, fileExists, readJSON, type Paths } from './paths';

export const loopback = '127.0.0.1';
export const controllerPort = 9090;
export const controller = `http://${loopback}:${controllerPort}`;
// WinINet rejects a bare IPv6 literal in this list; preserve the legacy bypass entries.
export const defaultBypass = ['localhost', '127.*', '192.168.*', '10.*', ...Array.from({ length: 16 }, (_, i) => `172.${i + 16}.*`), '<local>'].join(';');

export interface Settings { source: string; systemProxy: boolean }
export async function loadSettings(paths: Paths) {
  const settings = await readJSON<Settings>(paths.settings);
  if (settings && (typeof settings.source !== 'string' || typeof settings.systemProxy !== 'boolean')) throw new Error('Invalid settings.json');
  return settings;
}
export function saveSettings(paths: Paths, settings: Settings) {
  return atomicWrite(paths.settings, JSON.stringify(settings, null, 2));
}

function mapping(value: unknown) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function port(value: unknown, fallback: number, name: string) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`Invalid ${name}`);
  return value;
}

export function managedConfig(text: string) {
  const document = Bun.YAML.parse(text.replace(/^\uFEFF/, ''));
  if (!mapping(document)) throw new Error('Expected one Mihomo YAML mapping');
  const config = document as Record<string, unknown>;
  if (Array.isArray(config.listeners) && config.listeners.length) throw new Error('Custom listeners are not supported in the loopback-only mode');
  if (Array.isArray(config.tunnels) && config.tunnels.length) throw new Error('Custom tunnels are not supported in the loopback-only mode');
  for (const key of ['listeners', 'ss-config', 'vmess-config', 'tuic-server', 'iptables', 'ebpf', 'external-controller-tls', 'external-controller-unix', 'external-controller-pipe', 'external-controller-cors', 'external-doh-server', 'external-ui', 'external-ui-name', 'external-ui-url', 'authentication', 'skip-auth-prefixes', 'lan-allowed-ips', 'lan-disallowed-ips', 'secret', 'external-controller-routing-mark', 'tunnels']) delete config[key];
  const mixed = port(config['mixed-port'], 0, 'mixed-port');
  let http = port(config.port, mixed ? 0 : 7890, 'port');
  if (!mixed && !http) http = 7890;
  const socks = port(config['socks-port'], 0, 'socks-port');
  config.port = http;
  config['mixed-port'] = mixed;
  config['socks-port'] = socks;
  config['redir-port'] = 0;
  config['tproxy-port'] = 0;
  config['allow-lan'] = false;
  config['bind-address'] = loopback;
  config['external-controller'] = `${loopback}:${controllerPort}`;
  config['external-controller-cors'] = { 'allow-origins': ['http://127.0.0.1:8910'], 'allow-private-network': false };
  config['tun'] = { enable: false };
  // The CLI persists explicit choices by source profile, independently of the shared core cache.
  const profile = mapping(config.profile) ? config.profile as Record<string, unknown> : {};
  config.profile = { ...profile, 'store-selected': false };
  const dns = mapping(config.dns) ? config.dns as Record<string, unknown> : undefined;
  let dnsPort = 0;
  if (dns?.listen) {
    const match = /:(\d+)$/.exec(String(dns.listen));
    if (!match) throw new Error('Invalid dns.listen');
    dnsPort = port(Number(match[1]), 0, 'dns.listen');
    dns.listen = `${loopback}:${dnsPort}`;
  }
  const ports = [controllerPort, http, mixed, socks, dnsPort].filter(Boolean);
  if (new Set(ports).size !== ports.length) throw new Error('Mihomo listening ports must be distinct');
  const geo = ['geosite.dat', config['geodata-mode'] === true ? 'geoip.dat' : 'geoip.metadb'] as string[];
  if (/\b(?:IP-ASN|SRC-IP-ASN),/i.test(text)) geo.push('ASN.mmdb');
  return { yaml: Bun.YAML.stringify(config, null, 2) + '\n', proxyPort: mixed || http, ports, geo };
}

export async function sourceConfig(source: string) {
  if (!(await fileExists(source))) throw new Error('Source YAML is missing');
  if (Bun.file(source).size > 16 * 1024 * 1024) throw new Error('Source YAML exceeds 16 MiB');
  try { return managedConfig(await Bun.file(source).text()); }
  catch (error) { if (error instanceof SyntaxError) throw new Error('Could not parse source YAML'); throw error; }
}

export async function importGeo(paths: Paths, source: string, names: string[]) {
  for (const name of names) {
    const destination = join(paths.runtime, name);
    const existing = join(dirname(resolve(source)), name);
    if (!(await fileExists(destination)) && await fileExists(existing)) {
      const file = Bun.file(existing);
      if (file.size > 0 && file.size <= 64 * 1024 * 1024) await atomicWrite(destination, await file.bytes());
    }
  }
}
