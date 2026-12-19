import { defaultBypass, loopback } from './config';
import type { CoreEngine, Prepared } from './core';
import type { Target } from './proxy';

interface Lease { enable(target: Target): Promise<void>; restore(): Promise<boolean> }
type Phase = 'idle' | 'starting' | 'running' | 'recovering' | 'failed' | 'stopped';
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export class CoreService {
  phase: Phase = 'idle';
  coreError = '';
  proxyError = '';
  proxyActive = false;
  autoProxy = false;
  config?: Prepared;
  restarts = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private pendingHealth?: Promise<void>;
  private retryAt = 0;
  private proxyConflict = false;

  constructor(private engine: CoreEngine, private lease: Lease, private authorizeProxy: () => boolean, private pause = Bun.sleep, private event: (message: string, warning?: boolean) => void = () => {}) {}

  serial<T>(action: () => Promise<T>) {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }

  private async updateProxy(enabled: boolean) {
    if (enabled) {
      if (!this.config || !this.authorizeProxy()) throw new Error('Proxy recovery watchdog is not available; system proxy was not changed');
      await this.lease.enable({ server: `${loopback}:${this.config.proxyPort}`, bypass: defaultBypass });
    } else await this.lease.restore();
    this.proxyActive = enabled;
    this.proxyError = '';
  }

  private async keepProxy() {
    if (!this.autoProxy || this.proxyConflict) return;
    try { await this.updateProxy(true); }
    catch (error) { this.proxyActive = false; this.proxyError = errorText(error); this.proxyConflict = true; }
  }

  private async startCore(recovering: boolean) {
    if (!this.config) throw new Error('No managed configuration');
    this.phase = recovering ? 'recovering' : 'starting';
    if (recovering) this.event('正在重启 Mihomo 核心。');
    try {
      await this.engine.stop();
      for (let attempt = 0; ; attempt++) {
        try { await this.engine.start(this.config); break; }
        catch (error) {
          await this.engine.stop();
          if (attempt === 2) throw error;
          await this.pause(500 * (attempt + 1));
        }
      }
      this.coreError = '';
      this.phase = 'running';
      if (recovering) this.restarts++;
      await this.keepProxy();
      this.event(`${recovering ? 'Mihomo 核心已重启' : 'Mihomo 核心已就绪'}：${loopback}:${this.config.proxyPort}`);
      if (this.proxyError) this.event(`Windows 系统代理：${this.proxyError}`, true);
      else this.event(this.proxyActive ? 'Windows 系统代理已开启。' : 'Windows 系统代理未开启。');
    } catch (error) {
      this.phase = 'failed';
      this.coreError = errorText(error);
      this.retryAt = Date.now() + 30_000;
      try { await this.updateProxy(false); }
      catch (restoreError) { this.proxyError = errorText(restoreError); this.proxyConflict = true; }
      throw error;
    }
  }

  async boot(config: Prepared, systemProxy: boolean) {
    this.config = config;
    this.autoProxy = systemProxy;
    await this.startCore(false);
  }

  heartbeat() {
    if (this.pendingHealth) return this.pendingHealth;
    const pending = this.serial(async () => {
      if (!this.config || this.phase === 'stopped' || this.phase === 'idle') return;
      if (this.phase === 'failed') {
        if (Date.now() >= this.retryAt) await this.startCore(true);
        return;
      }
      if (!await this.engine.health(this.config)) {
        await this.pause(350);
        if (!await this.engine.health(this.config)) { await this.startCore(true); return; }
      }
      await this.keepProxy();
    });
    this.pendingHealth = pending;
    void pending.finally(() => { this.pendingHealth = undefined; }).catch(() => {});
    return pending;
  }

  async setProxy(enabled: boolean) {
    if (enabled && (!this.config || this.phase !== 'running' || !await this.engine.health(this.config))) throw new Error('Mihomo must be ready to enable the system proxy');
    await this.updateProxy(enabled);
    this.autoProxy = enabled;
    this.proxyConflict = false;
  }

  async restart() { await this.startCore(true); }

  async stop() {
    await this.updateProxy(false);
    await this.engine.stop();
    this.phase = 'stopped';
  }
}
