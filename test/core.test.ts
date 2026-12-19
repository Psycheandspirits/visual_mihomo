import { expect, test } from 'bun:test';
import { CoreService } from '../src/service';
import type { CoreEngine, Prepared } from '../src/core';

const config: Prepared = { yaml: '', proxyPort: 7890, ports: [7890, 9090], geo: [] };
function fixture() {
  const events: string[] = [];
  const state = { healthy: true, fail: false, nextHealth: [] as boolean[] };
  const engine: CoreEngine = {
    start: async () => { events.push('start'); if (state.fail) throw new Error('cannot start'); },
    stop: async () => { events.push('stop'); },
    health: async () => state.nextHealth.shift() ?? state.healthy,
    reload: async () => {},
  };
  const lease = { enable: async () => { events.push('proxy-on'); }, restore: async () => { events.push('proxy-restore'); return true; } };
  const service = new CoreService(engine, lease, () => true, async () => {});
  return { service, events, state };
}

test('core API failure triggers a single queued restart, with proxy refreshed after readiness', async () => {
  const { service, events, state } = fixture();
  await service.boot(config, true);
  expect(events).toEqual(['stop', 'start', 'proxy-on']);
  events.length = 0;
  state.healthy = false;
  await Promise.all([service.heartbeat(), service.heartbeat(), service.heartbeat()]);
  expect(events).toEqual(['stop', 'start', 'proxy-on']);
  expect(service.restarts).toBe(1);
});

test('transient API issue is rechecked without restarting', async () => {
  const { service, events, state } = fixture();
  await service.boot(config, false);
  events.length = 0;
  state.nextHealth.push(false, true);
  await service.heartbeat();
  expect(events).toEqual([]);
});

test('bounded startup retries restore rather than leave system pointed at a dead core', async () => {
  const { service, events, state } = fixture();
  await service.boot(config, true);
  events.length = 0;
  state.healthy = false;
  state.fail = true;
  await expect(service.heartbeat()).rejects.toThrow('cannot start');
  expect(events.filter(event => event === 'start')).toHaveLength(3);
  expect(events.at(-1)).toBe('proxy-restore');
  expect(service.phase).toBe('failed');
});
