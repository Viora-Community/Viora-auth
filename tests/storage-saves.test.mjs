import test from 'node:test';
import assert from 'node:assert/strict';
import { createFailover } from '../b2.js';

function setup() {
  const calls = []; let clock = 1e6, primary = 200;
  const account = name => async method => { calls.push(name + ' ' + method); return new Response(null, { status: name === 'primary' ? primary : 200 }); };
  const f = createFailover({ env: {}, primarySend: account('primary'), secondary: { missing: [], raw: account('secondary'), list: async () => ({ keys: [] }), deleteMarker: async () => {} }, log: { error() {}, log() {} }, now: () => clock });
  return { f, calls, wait: ms => { clock += ms; }, fail: status => { primary = status; } };
}
const puts = calls => calls.filter(c => c.endsWith('PUT')).length;

test('saving the same content again is skipped on the primary', async () => {
  const { f, calls } = setup();
  await f.put('a.json', '{"n":1}'); await f.put('a.json', '{"n":1}');
  assert.equal(puts(calls), 1);
  assert.equal(calls.filter(c => c === 'secondary PUT').length, 0, 'the secondary is not used while the primary works');
  assert.equal(f.status().counters.unchangedSkipped, 1);
});

test('changed content, a delete, or ten minutes later saves again', async () => {
  const { f, calls, wait } = setup();
  await f.put('a.json', '1'); await f.put('a.json', '2');
  await f.del('a.json'); await f.put('a.json', '2');
  wait(10 * 60e3); await f.put('a.json', '2');
  assert.equal(puts(calls), 4);
  assert.equal(calls.filter(c => c === 'secondary PUT').length, 0);
});

test('a save that only reached the secondary is never treated as done', async () => {
  const { f, calls, fail } = setup();
  fail(403);
  await f.put('a.json', '1'); await f.put('a.json', '1');
  assert.equal(calls.filter(c => c === 'secondary PUT').length, 4); // two saves and two markers
});

test('rewards stop saving once today has nothing left to count', async () => {
  const { createRewardsService } = await import('../rewards.js');
  const map = new Map(); let writes = 0;
  const rewards = createRewardsService({ getJson: async k => structuredClone(map.get(k)) ?? null, putJson: async (k, v) => { writes++; map.set(k, structuredClone(v)); }, now: () => Date.parse('2026-12-13T12:00:00Z') });
  for (let i = 0; i < 3; i++) await rewards.recordActivity('a@x.com', { event: 'chat' });
  const before = writes;
  for (let i = 0; i < 20; i++) await rewards.recordActivity('a@x.com', { event: 'chat' });
  assert.equal(writes, before);
});

test('a recent file is reused, and a save or delete replaces it at once', async () => {
  let clock = 0, reads = 0, gate = null;
  const stored = new Map([['users/a.json', 'v1']]);
  const f = createFailover({
    env: {}, freshMs: 30000, now: () => clock,
    secondary: { missing: ['X'], raw: async () => new Response(null, { status: 404 }) },
    primarySend: async (method, key, body) => {
      if (method === 'PUT') { stored.set(key, String(body)); return new Response(''); }
      if (method === 'DELETE') { stored.delete(key); return new Response(null, { status: 204 }); }
      reads += 1;
      const value = stored.get(key);
      if (gate) await gate;
      return value === undefined ? new Response(null, { status: 404 }) : new Response(value);
    }
  });
  const read = async () => (await f.get('users/a.json')).response.text();
  assert.equal(await read(), 'v1'); assert.equal(await read(), 'v1'); assert.equal(reads, 1);
  clock += 31000; await read(); assert.equal(reads, 2);
  await f.put('users/a.json', 'v2', 'text/plain'); assert.equal(await read(), 'v2'); assert.equal(reads, 2);
  clock += 31000;
  let release; gate = new Promise(r => { release = r; });
  const slow = read(); await new Promise(r => setImmediate(r));
  await f.put('users/a.json', 'v3', 'text/plain'); release(); gate = null; await slow;
  assert.equal(await read(), 'v3', 'a slow read that overlapped a save must not restore the old content');
  await f.del('users/a.json');
  assert.equal((await f.get('users/a.json')).response.status, 404);
});
