import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createFailover } from '../b2.js';

const hash = name => crypto.createHash('sha256').update(name).digest('hex');
const userKey = name => `users/${hash(name)}.json`;

/** Two in-memory buckets; `state.down` makes the primary refuse everything, listing included. */
function setup() {
  const primary = new Map(), standby = new Map(), state = { down: false, clock: 0 };
  const answer = (store, method, key, body) => {
    if (method === 'PUT') { store.set(key, Buffer.from(body)); return new Response(null, { status: 200 }); }
    if (method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    return store.has(key) ? new Response(store.get(key), { status: 200 }) : new Response(null, { status: 404 });
  };
  const secondary = {
    missing: [],
    raw: async (method, key, body) => answer(standby, method, key, body),
    get: async key => standby.has(key) ? { body: standby.get(key) } : null,
    list: async prefix => ({ keys: [...standby.keys()].filter(k => k.startsWith(prefix)), truncated: false }),
    deleteMarker: async key => { standby.delete(key); }
  };
  const make = () => createFailover({
    env: {}, secondary, now: () => state.clock, log: { log() {}, error() {} },
    primarySend: async (method, key, body) => state.down ? new Response(null, { status: 503 }) : answer(primary, method, key, body),
    primaryList: async () => { if (state.down) throw new Error('down'); return { keys: [...primary.keys()], truncated: false }; }
  });
  const recover = () => { state.down = false; state.clock += 120000; };
  return { primary, standby, state, make, recover };
}
const read = async (store, key) => { const { response } = await store.get(key); return response.ok ? response.text() : null; };
const signUp = async (store, key, value) => {
  await assert.rejects(store.get(key), { code: 'PRIMARY_UNKNOWN' });
  assert.equal(await store.createTemporary(key, value, 'application/json'), true);
};

test('a new account made during a full outage is copied to the primary', async () => {
  const s = setup(), store = s.make(), key = userKey('new');
  s.state.down = true;
  await signUp(store, key, '{"v":1}');
  await store.put(key, '{"v":2}', 'application/json'); // e.g. the login time
  const own = `planner/${hash('new')}.json`;
  assert.equal(await read(store, own), null, 'a temporary account starts with no files');
  await store.put(own, '{"tasks":1}', 'application/json');
  assert.equal(s.primary.size, 0);
  s.recover();
  await s.make().resync(); // a restarted server still knows the account is temporary
  assert.equal(s.primary.get(key).toString(), '{"v":2}');
  assert.equal(s.primary.get(own).toString(), '{"tasks":1}');
});

for (const [label, settleBy] of [['resync', store => store.resync()], ['the next read', (store, key) => store.get(key)], ['the next save', (store, key) => store.put(`planner/${key.slice(6, -5)}.json`, '{"other":1}', 'application/json')]]) {
  test(`a temporary account never replaces an existing one (settled by ${label})`, async () => {
    const s = setup(), store = s.make(), key = userKey('taken'), planner = `planner/${hash('taken')}.json`;
    s.primary.set(key, Buffer.from('{"real":true}'));
    s.primary.set(planner, Buffer.from('{"realTasks":true}'));
    s.state.down = true;
    await signUp(store, key, '{"intruder":true}');
    await store.put(planner, '{"intruderTasks":true}', 'application/json');
    s.recover();
    await settleBy(store, key);
    assert.equal(await read(store, key), '{"real":true}');
    assert.equal(s.primary.get(key).toString(), '{"real":true}');
    assert.ok(!String(s.primary.get(planner)).includes('intruder'));
    assert.ok(!s.standby.has(key));
    assert.equal(store.isTemporary(key), false);
  });
}

test('a standby copy of an existing account blocks sign-up', async () => {
  const s = setup(), store = s.make(), key = userKey('copied');
  s.standby.set(key, Buffer.from('{}'));
  s.state.down = true;
  await assert.rejects(store.get(key), error => error.code !== 'PRIMARY_UNKNOWN');
});

test('while reads are refused but uploads work, a temporary account writes nothing to the primary', async () => {
  const primary = new Map([[userKey('capped'), Buffer.from('{"real":true}')]]), standby = new Map();
  const ok = (store, method, key, body) => {
    if (method === 'PUT') { store.set(key, Buffer.from(body)); return new Response(null, { status: 200 }); }
    return store.has(key) ? new Response(store.get(key), { status: 200 }) : new Response(null, { status: 404 });
  };
  let clock = 0;
  const store = createFailover({
    env: {}, now: () => clock, log: { log() {}, error() {} },
    secondary: { missing: [], raw: async (method, key, body) => ok(standby, method, key, body), list: async () => ({ keys: [], truncated: false }), get: async () => null, deleteMarker: async key => { standby.delete(key); } },
    primarySend: async (method, key, body) => method === 'PUT' ? ok(primary, method, key, body) : new Response(null, { status: 403 }),
    primaryList: async () => { throw new Error('capped'); }
  });
  await signUp(store, userKey('capped'), '{"intruder":true}');
  clock += 120000; // the server tries the primary again, and reads are still refused
  await store.put(userKey('capped'), '{"intruder":2}', 'application/json');
  await store.resync();
  assert.equal(primary.get(userKey('capped')).toString(), '{"real":true}');
});
