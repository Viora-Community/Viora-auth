import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushService } from '../push.js';

function make(envOverride = {}, sendImpl) {
  const files = new Map(), sent = [];
  const webpush = { setVapidDetails() {}, async sendNotification(sub, payload, opts) { sent.push({ sub, payload: JSON.parse(payload), opts }); if (sendImpl) return sendImpl(sub); return { statusCode: 201 }; } };
  const svc = createPushService({
    read: async (k, f) => structuredClone(files.get(k) ?? f), write: async (k, v) => { files.set(k, structuredClone(v)); return v; }, withLock: (k, fn) => fn(),
    webpush, env: { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv', ...envOverride }
  });
  return { svc, files, sent };
}
const good = n => ({ endpoint: 'https://push.example/' + n, keys: { p256dh: 'BPabc_-123', auth: 'au_th-1' } });

test('push stays off without VAPID keys and sends nothing', async () => {
  const { svc, sent } = make({ VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' });
  assert.equal(svc.configured(), false);
  assert.deepEqual(await svc.send('u1', { title: 'x', body: 'y' }), { sent: 0 });
  assert.equal(sent.length, 0);
});

test('rejects invalid device registrations', async () => {
  const { svc } = make();
  for (const bad of [null, {}, { endpoint: 'http://insecure.example/x', keys: { p256dh: 'a', auth: 'b' } }, { endpoint: 'https://p.example/x', keys: {} }, { endpoint: 'https://p.example/x', keys: { p256dh: 'a b', auth: 'c' } }]) {
    assert.equal((await svc.subscribe('u1', bad)).ok, false);
  }
});

test('one device is stored once, newest first, capped at 8, and can be removed', async () => {
  const { svc, files } = make();
  await svc.subscribe('u1', good(1)); await svc.subscribe('u1', good(1));
  assert.equal(files.get('community/push/u1.json').devices.length, 1);
  for (let i = 2; i <= 12; i++) await svc.subscribe('u1', good(i));
  const devices = files.get('community/push/u1.json').devices;
  assert.equal(devices.length, 8); assert.equal(devices[0].endpoint, 'https://push.example/12');
  await svc.unsubscribe('u1', 'https://push.example/12');
  assert.equal(files.get('community/push/u1.json').devices.length, 7);
});

test('sends a short payload to every device and drops expired ones', async () => {
  const { svc, files, sent } = make({}, sub => { if (sub.endpoint.endsWith('/2')) { const e = new Error('gone'); e.statusCode = 410; throw e; } return { statusCode: 201 }; });
  await svc.subscribe('u1', good(1)); await svc.subscribe('u1', good(2));
  const result = await svc.send('u1', { title: 'Viora Community', body: 'Sam: hi '.repeat(60), url: 'community.html', tag: 'vc-message' });
  assert.equal(result.sent, 1); assert.equal(sent.length, 2);
  assert.ok(sent[0].payload.body.length <= 140);
  assert.deepEqual(files.get('community/push/u1.json').devices.map(d => d.endpoint), ['https://push.example/1'], 'the 410 device is removed');
});
