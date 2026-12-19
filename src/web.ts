import { maxProfile } from './assets';
import { coreFetch, webUrl } from './core';
import { errorText, type CoreService } from './service';

interface Hooks {
  instance: { id: string; token: string };
  service: CoreService;
  shutdown(): Promise<void>;
  streamSignal(): AbortSignal;
  assetsStatus(): Promise<unknown>;
  stageProfile(source: { url: string } | { name: string; bytes: Uint8Array }): Promise<unknown>;
  queueProfile(id: unknown): Promise<void>;
  backupGeo(path: unknown): Promise<unknown>;
  queueGeo(path: unknown): Promise<unknown>;
  selectionWarning(): string;
  select(group: unknown, node: unknown): Promise<void>;
  setProxy(enabled: boolean): Promise<void>;
  reload(): Promise<void>;
}
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown, status = 200) => Response.json(body, { headers, status });
const readPaths = new Set(['/proxies', '/connections', '/rules', '/configs', '/traffic', '/logs', '/version']);
const name = (value: unknown) => {
  if (typeof value !== 'string' || !value.length || value.length > 512) throw new Error('代理组或节点名称无效。');
  return encodeURIComponent(value);
};

export function relayStream(body: ReadableStream<Uint8Array>, signal: AbortSignal, failed: () => void) {
  const reader = body.getReader();
  let closed = false;
  let finish: () => void;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        if (closed) return;
        closed = true;
        signal.removeEventListener('abort', finish);
        controller.close();
        void reader.cancel().catch(() => {});
      };
      if (signal.aborted) finish();
      else signal.addEventListener('abort', finish, { once: true });
    },
    async pull(controller) {
      if (closed || signal.aborted) return;
      try {
        const { done, value } = await reader.read();
        if (closed || signal.aborted) return;
        if (done) finish();
        else controller.enqueue(value);
      } catch {
        if (!closed && !signal.aborted) { finish(); failed(); }
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', finish);
      return reader.cancel().catch(() => {});
    },
  });
}

export function apiHandler(hooks: Hooks) {
  const { service } = hooks;
  function health() { void service.heartbeat().catch(() => {}); }
  async function request(path: string, options: RequestInit = {}, timeout = 4500) {
    if (service.phase !== 'running') throw new Error('Mihomo 尚未就绪。');
    try {
      const response = await coreFetch(path, { ...options, signal: options.signal ?? AbortSignal.timeout(timeout) });
      if (response.ok) return response;
      await response.body?.cancel();
      if (response.status >= 500) health();
      throw new Error(`Mihomo 返回 HTTP ${response.status}`);
    } catch (error) {
      if (!errorText(error).startsWith('Mihomo 返回 HTTP')) health();
      throw error;
    }
  }
  async function mutate(path: string, method: string, body?: unknown, timeout?: number) {
    const response = await request(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }, timeout);
    const text = await response.text();
    return text ? JSON.parse(text) : { ok: true };
  }
  return async function handle(req: Request) {
    const origin = req.headers.get('origin');
    const cli = req.headers.get('x-visual-control') === hooks.instance.token;
    if (req.headers.get('host') !== new URL(webUrl).host || (origin && origin !== webUrl) || (req.method !== 'GET' && !cli && origin !== webUrl)) return json({ error: '只允许本机同源请求。' }, 403);
    const path = new URL(req.url).pathname;
    try {
      if (req.method === 'GET' && path === '/api/assets') return json(await hooks.assetsStatus());
      if (req.method === 'POST' && path === '/api/assets/profile') {
        const mode = req.headers.get('content-type')?.split(';')[0];
        const limit = mode === 'application/json' ? 8192 : maxProfile;
        const advertised = req.headers.get('content-length');
        if (advertised && Number(advertised) > limit) return json({ error: '导入文件或链接超出大小限制。' }, 413);
        if (!req.body) return json({ error: '请选择配置文件或填写订阅链接。' }, 400);
        const reader = req.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) return json({ error: '导入文件或链接超出大小限制。' }, 413);
            chunks.push(value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        const bytes = Buffer.concat(chunks, size);
        if (mode === 'application/json') {
          let body: { url?: unknown } | null;
          try { body = JSON.parse(bytes.toString('utf8')); } catch { return json({ error: '订阅请求格式无效。' }, 400); }
          if (typeof body?.url !== 'string' || !body.url.trim()) return json({ error: '请填写 HTTPS 订阅链接。' }, 400);
          return json(await hooks.stageProfile({ url: body.url.trim() }));
        }
        if (mode !== 'application/octet-stream') return json({ error: '请选择 YAML 配置文件。' }, 415);
        let name: string;
        try { name = decodeURIComponent(req.headers.get('x-profile-name') ?? ''); } catch { return json({ error: '文件名无效。' }, 400); }
        if (!/\.ya?ml$/i.test(name) || /[/\\]/.test(name)) return json({ error: '请选择 .yaml 或 .yml 配置文件。' }, 400);
        return json(await hooks.stageProfile({ name, bytes }));
      }
      if (req.method === 'GET' && path === '/api/instance' && cli) return json({ id: hooks.instance.id });
      if (req.method === 'GET' && path === '/api/status') return json({ instanceId: hooks.instance.id, phase: service.phase, coreError: service.coreError, proxyError: service.proxyError, proxyActive: service.proxyActive, restarts: service.restarts, proxyPort: service.config?.proxyPort, selectionWarning: hooks.selectionWarning() });
      if (req.method === 'GET' && path.startsWith('/api/core/')) {
        const endpoint = path.slice('/api/core'.length);
        if (!readPaths.has(endpoint)) return json({ error: '请求不存在。' }, 404);
        const streaming = endpoint === '/traffic' || endpoint === '/logs';
        if (!streaming) {
          const response = await request(endpoint);
          return new Response(response.body, { headers: { ...headers, 'Content-Type': 'application/json' } });
        }
        const shutdown = hooks.streamSignal();
        if (shutdown.aborted || service.phase !== 'running') return json({ error: '实时数据暂不可用。' }, 503);
        const signal = AbortSignal.any([req.signal, shutdown]);
        try {
          const upstream = await coreFetch(endpoint, { signal });
          if (!upstream.ok || !upstream.body) {
            await upstream.body?.cancel();
            if (!signal.aborted && upstream.status >= 500) health();
            return json({ error: '实时数据暂不可用。' }, 503);
          }
          return new Response(relayStream(upstream.body, signal, health), { headers: { ...headers, 'Content-Type': 'application/x-ndjson' } });
        } catch {
          if (!signal.aborted) health();
          return json({ error: '实时数据暂不可用。' }, 503);
        }
      }
      if (req.method === 'POST' && path === '/api/stop') { await hooks.shutdown(); return json({ ok: true }); }
      if (req.method === 'POST' && path === '/api/action') {
        if (req.headers.get('content-type')?.split(';')[0] !== 'application/json' || Number(req.headers.get('content-length')) > 4096) return json({ error: '需要 JSON 格式的操作请求。' }, 415);
        const text = await req.text();
        if (text.length > 4096) return json({ error: '操作请求过大。' }, 413);
        const body = JSON.parse(text) as Record<string, unknown>;
        switch (body.action) {
          case 'proxy': if (typeof body.enabled !== 'boolean') throw new Error('系统代理设置无效。'); await hooks.setProxy(body.enabled); break;
          case 'activate-profile': await hooks.queueProfile(body.id); break;
          case 'backup-geo': return json(await hooks.backupGeo(body.directory));
          case 'restore-geo': return json(await hooks.queueGeo(body.directory));
          case 'reload': await hooks.reload(); break;
          case 'restart': await service.serial(() => service.restart()); break;
          case 'flush': await mutate('/cache/fakeip/flush', 'POST'); await mutate('/cache/dns/flush', 'POST'); break;
          case 'geo': await service.serial(() => mutate('/configs/geo', 'POST', {}, 180_000)); break;
          case 'select': await hooks.select(body.group, body.node); break;
          case 'delay': {
            const query = new URLSearchParams({ timeout: '5000', url: 'http://www.gstatic.com/generate_204' });
            const endpoint = body.node ? `/proxies/${name(body.node)}` : `/group/${name(body.group)}`;
            return json(await mutate(`${endpoint}/delay?${query}`, 'GET', undefined, 120_000));
          }
          case 'disconnect': await mutate(`/connections/${name(body.id)}`, 'DELETE'); break;
          case 'mode': {
            if (typeof body.mode !== 'string' || !['rule', 'global', 'direct'].includes(body.mode)) throw new Error('路由模式无效。');
            await mutate('/configs', 'PATCH', { mode: body.mode }); break;
          }
          default: return json({ error: '不支持的操作。' }, 400);
        }
        return json({ ok: true });
      }
      return json({ error: '请求不存在。' }, 404);
    } catch (error) { return json({ error: errorText(error) }, 409); }
  };
}
