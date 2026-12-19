import { join } from 'node:path';
import proxyScript from './windows-proxy.ps1' with { type: 'text' };
import type { ProxyBackend, ProxySnapshot, Target } from './proxy';

export async function runPowerShell<T>(script: string, payload: unknown, timeout = 12_000): Promise<T> {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const prolog = "$ErrorActionPreference = 'Stop'; [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false); [Console]::OutputEncoding = [Console]::InputEncoding; $request = [Console]::In.ReadToEnd() | ConvertFrom-Json;\n";
  const child = Bun.spawn([powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prolog + script, 'utf16le').toString('base64')], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
    signal: AbortSignal.timeout(timeout),
  });
  child.stdin.write(JSON.stringify(payload));
  child.stdin.end();
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  if (code !== 0) {
    const message = stderr.match(/VM: ([^\r\n]+)/)?.[1];
    if (process.env.VISUAL_MIHOMO_DEBUG === '1') console.error(stderr);
    throw new Error(message ?? 'Windows integration failed (set VISUAL_MIHOMO_DEBUG=1 for diagnostics)');
  }
  return JSON.parse(stdout) as T;
}
function proxyCall(operation: string, expected?: ProxySnapshot, before?: ProxySnapshot, target?: Target) {
  return runPowerShell<ProxySnapshot>(proxyScript, { operation, expected, before, target });
}
export const windowsProxy: ProxyBackend = {
  read: () => proxyCall('read'),
  inject: (expected, target) => proxyCall('inject', expected, undefined, target),
  restore: (expected, before) => proxyCall('restore', expected, before),
};
