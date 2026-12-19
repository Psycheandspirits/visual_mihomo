const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  return item;
};
const proxy = el<HTMLButtonElement>('proxy');
const statusLabel = el('core-status');
const notice = el('notice');
let view = 'groups';
let phase = '';
let proxyOn = false;
let stopping = false;
let instanceId: string | undefined;
let statusPending = false;
let rules: Array<{ type: string; payload: string; proxy: string }> = [];
let logAbort: AbortController | undefined;
let trafficAbort: AbortController | undefined;
const points: number[] = [];
const phases: Record<string, string> = { idle: '等待配置', starting: '正在启动', running: '已运行', recovering: '正在恢复', failed: '启动失败', stopped: '已停止' };
const groupTypes: Record<string, string> = { Selector: '手动选择', URLTest: '自动测速', Fallback: '故障转移', LoadBalance: '负载均衡', Relay: '中继' };
const manual = new Set(['Selector', 'URLTest', 'Fallback']);
const logLevels: Record<string, string> = { debug: '调试', info: '信息', warning: '警告', error: '错误' };
function friendlyError(text: string) {
  if (text.startsWith('Windows integration failed')) return 'Windows 代理操作失败。可设置 VISUAL_MIHOMO_DEBUG=1 查看详情。';
  if (text.startsWith('Windows proxy was changed externally')) return '系统代理已被其他程序更改。未覆盖系统设置，恢复记录已保留。';
  if (text.startsWith('Proxy recovery watchdog is not available')) return '代理恢复监护进程未就绪，未修改系统代理。';
  if (text === 'Failed to fetch' || text === 'Load failed' || text.startsWith('NetworkError')) return '本地服务暂不可用，请稍后再试。';
  return text;
}

function message(text: string) { notice.textContent = text; notice.hidden = !text; }
function fail(error: unknown) { if (!stopping && phase !== 'offline' && phase !== 'stopped') message(friendlyError(error instanceof Error ? error.message : String(error))); }
async function api<T>(path: string, body?: Record<string, unknown>, post = false, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/${path}`, body || post ? { method: 'POST', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) } : { cache: 'no-store', signal });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? `请求失败（HTTP ${response.status}）`);
  if (data === null) throw new Error('服务返回了无效数据。');
  return data as T;
}
const action = <T = { ok: boolean }>(action: string, details = {}) => api<T>('action', { action, ...details });
async function busy(button: HTMLButtonElement, fn: () => Promise<void>) {
  button.disabled = true;
  message('');
  try { await fn(); } catch (error) { fail(error); } finally { button.disabled = false; }
}
function button(title: string, fn: () => Promise<void>) {
  const control = make('button', title);
  control.type = 'button';
  control.onclick = () => void busy(control, fn);
  return control;
}

function stopStreams() {
  trafficAbort?.abort();
  logAbort?.abort();
}

function controlsReady(ready: boolean) {
  proxy.disabled = !ready;
  for (const deck of document.querySelectorAll<HTMLElement>('.deck:not(#assets)')) deck.inert = !ready;
}

function offline() {
  if (phase !== 'offline') {
    stopStreams();
    message('');
    el('selection-warning').hidden = true;
    el('down').textContent = el('up').textContent = '--';
    el('trace').replaceChildren();
    points.length = 0;
  }
  const alreadyStopped = phase === 'stopped';
  if (!alreadyStopped) phase = 'offline';
  controlsReady(false);
  el('assets').inert = true;
  stop.disabled = true;
  proxy.textContent = alreadyStopped ? '已关闭' : '状态未知';
  el('proxy-status').textContent = '';
  statusLabel.textContent = alreadyStopped ? '已停止，系统代理已恢复。重新启动后将自动重连。' : '本地服务已断开。运行 visual-mihomo 后，此页面会自动重连。';
}

async function status() {
  if (stopping || statusPending) return;
  statusPending = true;
  try {
    const result = await api<{ instanceId?: string; phase: string; proxyActive: boolean; proxyPort?: number; restarts: number; coreError: string; proxyError: string; selectionWarning?: string }>('status', undefined, false, AbortSignal.timeout(1800));
    if (stopping || (phase === 'stopped' && instanceId === result.instanceId)) return;
    const replaced = !!instanceId && !!result.instanceId && instanceId !== result.instanceId;
    const wasReady = phase === 'running' && !replaced;
    if (replaced || phase === 'offline' || phase === 'stopped') {
      stopStreams();
      message('');
    }
    if (replaced) {
      points.length = 0;
      el('down').textContent = el('up').textContent = '--';
      el('trace').replaceChildren();
    }
    instanceId = result.instanceId;
    const assetsWereOffline = el('assets').inert;
    phase = result.phase;
    proxyOn = result.proxyActive;
    statusLabel.textContent = result.coreError ? friendlyError(result.coreError) : (phase === 'running' ? `核心正在运行 · 127.0.0.1:${result.proxyPort}` : `核心状态：${phases[phase] ?? '未知'}`);
    proxy.textContent = proxyOn ? '已开启 · 点击关闭' : '已关闭 · 点击开启';
    controlsReady(phase === 'running');
    el('assets').inert = phase === 'stopped';
    stop.disabled = phase === 'stopped';
    el('proxy-status').textContent = friendlyError(result.proxyError);
    const warning = el('selection-warning');
    warning.textContent = result.selectionWarning ?? '';
    warning.hidden = !warning.textContent;
    el('restarts').textContent = String(result.restarts);
    if (phase === 'running' && !wasReady) {
      startTraffic();
      void renderView().catch(fail);
    } else if (phase !== 'running' && wasReady) stopStreams();
    if (view === 'assets' && phase !== 'stopped' && (assetsWereOffline || replaced) && !(phase === 'running' && !wasReady)) void refreshAssets().catch(fail);
  } catch {
    if (!stopping) offline();
  } finally { statusPending = false; }
}

async function stream<T>(endpoint: string, signal: AbortSignal, onData: (data: T) => void) {
  const response = await fetch(`/api/core/${endpoint}`, { signal });
  if (!response.ok || !response.body) throw new Error(endpoint === 'traffic' ? '无法读取实时流量。' : '无法读取实时日志。');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += value;
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) onData(JSON.parse(line));
    }
  } finally { await reader.cancel().catch(() => {}); }
}
function size(bytes = 0) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) { bytes /= 1024; index++; }
  return `${bytes.toFixed(index ? 1 : 0)} ${units[index]}`;
}
function startTraffic() {
  trafficAbort?.abort();
  const abort = trafficAbort = new AbortController();
  void stream<{ down: number; up: number }>('traffic', abort.signal, row => {
    el('down').textContent = size(row.down);
    el('up').textContent = size(row.up);
    points.push(row.down + row.up);
    if (points.length > 28) points.shift();
    const max = Math.max(1, ...points);
    el('trace').replaceChildren(...points.map(value => { const bar = make('i'); bar.style.height = `${Math.max(4, 100 * value / max)}%`; return bar; }));
  }).catch(() => {}).finally(() => { if (!abort.signal.aborted && phase === 'running' && !stopping) setTimeout(() => { if (trafficAbort === abort && phase === 'running' && !stopping) startTraffic(); }, 2500); });
}

async function groups() {
  const { proxies } = await api<{ proxies: Record<string, { type: string; all?: string[]; now?: string; fixed?: string }> }>('core/proxies');
  const tiles = Object.entries(proxies).filter(([, group]) => group.all?.length).map(([groupName, group]) => {
    const tile = make('article'); tile.className = 'group';
    const head = make('div'); head.className = 'group-head';
    const title = make('strong', groupName); title.className = 'group-title'; title.title = groupName;
    const label = make('span'); label.className = 'group-current';
    head.append(title, label);
    const select = make('select'); select.className = 'group-select';
    const writable = manual.has(group.type);
    select.setAttribute('aria-label', `${groupName}：${writable ? '切换节点' : '选择测速节点'}`);
    const available = group.all ?? [];
    let committed = writable && group.type !== 'Selector' ? (group.fixed ?? '') : (group.now ?? '');
    if (!available.includes(committed)) committed = '';
    if (!committed) {
      const placeholder = make('option', writable && group.type !== 'Selector' ? '自动选择（可手动固定）' : '请选择节点');
      placeholder.value = ''; placeholder.disabled = true; select.append(placeholder);
    }
    for (const node of available) { const option = make('option', node); option.value = node; select.append(option); }
    select.value = committed;
    function labelFor(saved: string) {
      return `${groupTypes[group.type] ?? group.type} · ${saved && group.type !== 'Selector' && writable ? `已固定：${saved}` : `当前：${(group.type === 'Selector' ? saved : group.now) || '自动分配'}`}`;
    }
    function showLabel() { label.textContent = labelFor(committed); label.title = label.textContent; }
    showLabel();
    const controls = make('div'); controls.className = 'group-actions';
    const result = make('output'); result.className = 'group-result';
    if (writable) select.onchange = async () => {
      const node = select.value;
      if (!node) return;
      select.disabled = true;
      result.textContent = '正在切换…';
      try {
        await action('select', { group: groupName, node });
        committed = node;
        showLabel();
        result.textContent = '已切换并保存';
      } catch (error) {
        select.value = committed;
        result.textContent = '切换未完成';
        fail(error);
      } finally { select.disabled = false; }
    };
    controls.append(button('节点测速', async () => {
      const node = select.value || group.now || available[0];
      const row = await action<{ delay: number }>('delay', { node });
      result.textContent = row.delay > 0 ? `${row.delay} ms` : '测速超时';
    }), button('整组测速', async () => {
      const rows = await action<Record<string, number>>('delay', { group: groupName });
      result.textContent = Object.entries(rows).sort((a, b) => (a[1] || Infinity) - (b[1] || Infinity)).map(([node, ms]) => `${node}：${ms > 0 ? `${ms} ms` : '超时'}`).join(' / ');
    }));
    tile.append(head, select, controls, result);
    return tile;
  });
  el('group-list').replaceChildren(...(tiles.length ? tiles : [make('p', '当前配置没有代理组。')]));
}

async function connections() {
  const response = await api<{ connections?: Array<{ id: string; metadata: { host?: string; destinationIP?: string }; upload?: number; download?: number }> }>('core/connections');
  const rows = (response.connections ?? []).slice(0, 250).map(connection => {
    const row = make('div'); row.className = 'row';
    row.append(make('span', `${connection.metadata.host || connection.metadata.destinationIP || '未知目标'} · 下载 ${size(connection.download)} · 上传 ${size(connection.upload)}`), button('断开连接', async () => { await action('disconnect', { id: connection.id }); await connections(); }));
    return row;
  });
  el('connection-list').replaceChildren(...(rows.length ? rows : [make('p', '没有活动连接。')]));
}
function filterRules() {
  const query = el<HTMLInputElement>('rule-search').value.toLowerCase();
  el('rule-list').replaceChildren(...rules.map(row => `${row.type}  /  ${row.payload}  /  ${row.proxy}`).filter(row => row.toLowerCase().includes(query)).slice(0, 500).map(text => { const row = make('div'); row.className = 'row'; row.append(make('span', text)); return row; }));
}
async function renderView() {
  logAbort?.abort();
  if (view === 'assets') {
    if (phase && !el('assets').inert && !stopping) await refreshAssets();
    return;
  }
  if (phase !== 'running' || stopping) return;
  if (view === 'groups') await groups();
  else if (view === 'connections') await connections();
  else if (view === 'rules') { rules = (await api<{ rules: typeof rules }>('core/rules')).rules; filterRules(); }
  else if (view === 'tools') { el<HTMLSelectElement>('mode').value = (await api<{ mode: string }>('core/configs')).mode.toLowerCase(); }
  else if (view === 'logs') {
    const abort = logAbort = new AbortController();
    const lines: string[] = [];
    const out = el('log-list'); out.textContent = '正在等待日志…';
    void stream<{ type: string; payload: string }>('logs', abort.signal, item => {
      lines.push(`${logLevels[item.type] ?? item.type}：${item.payload}`);
      if (lines.length > 200) lines.shift();
      out.textContent = lines.join('\n'); out.scrollTop = out.scrollHeight;
    }).catch(() => {}).finally(() => { if (!abort.signal.aborted && !stopping && phase === 'running' && view === 'logs') setTimeout(() => { if (logAbort === abort && !stopping && phase === 'running' && view === 'logs') void renderView().catch(fail); }, 2500); });
  }
}

interface AssetsStatus {
  profile?: { id: string; name: string };
  profileActive: boolean;
  profileQueued: boolean;
  anotherProfileQueued: boolean;
  geoQueued: boolean;
}
const activateProfile = el<HTMLButtonElement>('activate-profile');
let assets: AssetsStatus | undefined;
let assetBusy = false;

function updateAssetButtons() {
  for (const submit of document.querySelectorAll<HTMLButtonElement>('#assets button[type="submit"]')) submit.disabled = assetBusy;
  activateProfile.disabled = assetBusy || !assets?.profile || assets.profileActive || assets.profileQueued;
}

async function refreshAssets() {
  assets = await api<AssetsStatus>('assets');
  const prepared = assets.profile;
  el('profile-state').textContent = prepared
    ? `${prepared.name} · ${assets.profileActive ? '当前已启用' : assets.profileQueued ? '已安排下次启用' : '已校验，尚未启用'}${assets.anotherProfileQueued ? '（另一个配置已安排下次启用）' : ''}`
    : '尚未通过面板导入配置。';
  el('geo-state').textContent = assets.geoQueued ? '有一份已校验的 GEO 备份等待下次启动恢复。' : '没有待恢复的 GEO 备份。';
  updateAssetButtons();
}

function assetFeedback(id: 'profile-feedback' | 'geo-feedback', text: string, error = false) {
  const output = el(id);
  output.textContent = text;
  output.dataset.error = String(error);
  output.hidden = !text;
}

async function assetAction(id: 'profile-feedback' | 'geo-feedback', working: string, task: () => Promise<string>) {
  if (assetBusy || el('assets').inert) return;
  assetBusy = true;
  updateAssetButtons();
  assetFeedback(id, working);
  try {
    assetFeedback(id, await task());
    await refreshAssets();
  } catch (error) {
    assetFeedback(id, friendlyError(error instanceof Error ? error.message : String(error)), true);
  } finally { assetBusy = false; updateAssetButtons(); }
}

el<HTMLFormElement>('profile-link-form').onsubmit = event => {
  event.preventDefault();
  void assetAction('profile-feedback', '正在下载并校验订阅…', async () => {
    const input = el<HTMLInputElement>('profile-url');
    await api('assets/profile', { url: input.value.trim() });
    input.value = '';
    return '订阅已校验。确认后可安排下次启用。';
  });
};
el<HTMLFormElement>('profile-file-form').onsubmit = event => {
  event.preventDefault();
  void assetAction('profile-feedback', '正在校验配置文件…', async () => {
    const input = el<HTMLInputElement>('profile-file');
    const file = input.files?.[0];
    if (!file || !file.size || file.size > 16 * 1024 * 1024) throw new Error('请选择不超过 16 MiB 的 YAML 文件。');
    const response = await fetch('/api/assets/profile', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Profile-Name': encodeURIComponent(file.name) }, body: file,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error ?? '文件导入失败。');
    input.value = '';
    return '配置已校验。确认后可安排下次启用。';
  });
};
activateProfile.onclick = () => void assetAction('profile-feedback', '正在安排启用…', async () => {
  const profile = assets?.profile;
  if (!profile) throw new Error('请先导入订阅配置。');
  await action('activate-profile', { id: profile.id });
  return '已安排启用；请停止服务并重新运行 visual-mihomo。';
});
el<HTMLFormElement>('geo-backup-form').onsubmit = event => {
  event.preventDefault();
  void assetAction('geo-feedback', '正在备份 GEO 数据…', async () => {
    const result = await action<{ directory: string; files: string[] }>('backup-geo', { directory: el<HTMLInputElement>('geo-backup-dir').value.trim() });
    el<HTMLInputElement>('geo-restore-dir').value = result.directory;
    return `备份目录：${result.directory}\n包含：${result.files.join('、')}`;
  });
};
el<HTMLFormElement>('geo-restore-form').onsubmit = event => {
  event.preventDefault();
  void assetAction('geo-feedback', '正在校验备份…', async () => {
    const result = await action<{ files: string[] }>('restore-geo', { directory: el<HTMLInputElement>('geo-restore-dir').value.trim() });
    return `已校验 ${result.files.join('、')}；请停止服务并重新运行 visual-mihomo 以完成恢复。`;
  });
};

for (const item of document.querySelectorAll<HTMLButtonElement>('nav [data-view]')) item.onclick = () => {
  el(view).hidden = true; view = item.dataset.view!; el(view).hidden = false;
  for (const option of document.querySelectorAll<HTMLButtonElement>('nav [data-view]')) option.setAttribute('aria-pressed', String(option === item));
  void renderView().catch(fail);
};
for (const item of document.querySelectorAll<HTMLButtonElement>('[data-action]')) item.onclick = () => void busy(item, async () => { await action(item.dataset.action!); message('操作完成。'); await status(); });
el('rule-search').oninput = filterRules;
el('refresh-connections').onclick = () => void connections().catch(fail);
el<HTMLSelectElement>('mode').onchange = event => void action('mode', { mode: (event.target as HTMLSelectElement).value }).catch(fail);
proxy.onclick = () => void busy(proxy, async () => { await action('proxy', { enabled: !proxyOn }); await status(); });
const stop = el<HTMLButtonElement>('stop');
stop.onclick = async () => {
  if (stopping || phase === 'stopped' || phase === 'offline') return;
  stopping = true;
  stop.disabled = true;
  controlsReady(false);
  el('assets').inert = true;
  message('');
  stopStreams();
  try {
    await api('stop', undefined, true);
    phase = 'stopped';
    offline();
  } catch (error) {
    stopping = false;
    stop.disabled = false;
    fail(error);
    if (phase === 'running') {
      startTraffic();
      void renderView().catch(fail);
    }
  } finally {
    stopping = false;
    void status();
  }
};
void status();
setInterval(() => void status(), 2500);
