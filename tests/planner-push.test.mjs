import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlannerPush, cleanSubscription } from '../planner-push.js';

const sub = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(22) } };

test('only real push services are accepted', () => {
  assert.ok(cleanSubscription(sub));
  for (const endpoint of ['https://localhost/x', 'http://web.push.apple.com/a', 'https://evilpush.apple.com.example.test/a', 'https://169.254.169.254/'])
    assert.equal(cleanSubscription({ ...sub, endpoint }), null, endpoint);
});

test('a due reminder is pushed once, and dead devices are forgotten', async () => {
  const store = new Map(), sent = []; let writes = 0, dead = false;
  const push = createPlannerPush({
    getJson: async key => store.get(key) ?? null,
    putJson: async (key, value) => { writes++; store.set(key, structuredClone(value)); },
    send: async (to, payload) => { if (dead) throw Object.assign(new Error('gone'), { statusCode: 410 }); sent.push(JSON.parse(payload)); },
  });
  const at = new Date(Date.now() + 60000).toISOString();
  await push.subscribe('a@example.test', sub, [{ id: 't1', title: 'Study', reminderAt: at }]);
  await push.tick(); assert.equal(sent.length, 0, 'not early');
  await push.tick(Date.parse(at) + 1000);
  const after = writes;
  await push.tick(Date.parse(at) + 31000);
  assert.equal(sent.length, 1); assert.equal(sent[0].body, 'Study');
  assert.equal(writes, after, 'quiet checks write nothing');
  await push.sync('nobody@example.test', []); assert.equal(writes, after);
  dead = true;
  await push.sync('a@example.test', [{ id: 't2', title: 'Next', reminderAt: at }]);
  await push.tick(Date.parse(at) + 1000);
  assert.deepEqual(Object.values(store.get('push/planner.json').accounts)[0].subs, []);
});

test('a one-off notification reaches the account devices and writes nothing', async () => {
  const store = new Map(), sent = []; let writes = 0;
  const push = createPlannerPush({
    getJson: async key => store.get(key) ?? null,
    putJson: async (key, value) => { writes++; store.set(key, structuredClone(value)); },
    send: async (to, payload) => { sent.push(JSON.parse(payload)); },
  });
  await push.subscribe('a@example.test', sub, []);
  const before = writes;
  assert.equal(await push.has('a@example.test'), true);
  assert.equal(await push.has('b@example.test'), false);
  assert.equal(await push.notify('a@example.test', { title: 'Viora Community', body: 'Hi' }), 1);
  assert.equal(await push.notify('b@example.test', { title: 'x' }), 0);
  assert.equal(sent.length, 1);
  assert.equal(writes, before);
});
