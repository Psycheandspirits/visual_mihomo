import { expect, test } from 'bun:test';
import { relayStream } from '../src/web';

test('canceling the service ends a pending downstream read and releases its upstream', async () => {
  let canceled = false;
  let failures = 0;
  const stop = new AbortController();
  const source = new ReadableStream<Uint8Array>({ cancel() { canceled = true; } });
  const reader = relayStream(source, stop.signal, () => { failures++; }).getReader();
  const pending = reader.read();
  stop.abort();
  expect(await pending).toEqual({ done: true, value: undefined });
  expect(canceled).toBe(true);
  expect(failures).toBe(0);
});

test('unexpected upstream errors end the stream and request a health check', async () => {
  let failures = 0;
  const source = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error('reset')); } });
  const reader = relayStream(source, new AbortController().signal, () => { failures++; }).getReader();
  expect(await reader.read()).toEqual({ done: true, value: undefined });
  expect(failures).toBe(1);
});
