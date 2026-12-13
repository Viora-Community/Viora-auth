import test from 'node:test';
import assert from 'node:assert/strict';
import { startKeepAwake, KEEP_AWAKE_MS } from '../keep-awake.js';

const ok = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) });

test('sends a tiny message and visits itself every 3 minutes', async () => {
  assert.equal(KEEP_AWAKE_MS, 180000);
  const calls = [];
  const k = startKeepAwake({ env: { RENDER_EXTERNAL_URL: 'https://viora.example/', NVIDIA_API_KEY: 'k' }, apiUrl: 'https://ai.example/v1', model: 'm', fetch: async (url, o) => { calls.push([url, o.body]); return ok(); } });
  await k.tick(); k.stop();
  assert.deepEqual(calls.map(c => c[0]), ['https://viora.example/', 'https://ai.example/v1/chat/completions']);
  assert.equal(JSON.parse(calls[1][1]).max_tokens, 1);
});

test('stays off without a public address or when switched off', () => {
  assert.equal(startKeepAwake({ env: {} }), null);
  assert.equal(startKeepAwake({ env: { RENDER_EXTERNAL_URL: 'https://v.example', KEEP_AWAKE: 'off' } }), null);
});

test('a failure is logged once and never thrown', async () => {
  const logs = [];
  const k = startKeepAwake({ env: { KEEP_AWAKE_URL: 'https://v.example' }, fetch: async () => { throw new Error('down'); }, log: m => logs.push(m) });
  await k.tick(); await k.tick(); k.stop();
  assert.equal(logs.length, 1);
});
