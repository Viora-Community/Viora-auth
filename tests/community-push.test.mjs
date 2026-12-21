import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCommunityService } from '../community.js';

const uid = email => createHash('sha256').update(email).digest('hex').slice(0, 24);
const [A, B] = ['a@x.com', 'b@x.com'];
const device = { endpoint: 'https://push.example/phone', keys: { p256dh: 'BPabc_-123', auth: 'au_th-1' } };

function setup(env) {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const files = new Map(), sent = [];
  const webpush = { setVapidDetails() {}, async sendNotification(sub, payload) { sent.push({ sub, payload: JSON.parse(payload) }); return { statusCode: 201 }; } };
  const users = [{ email: A, name: 'Ann' }, { email: B, name: 'Ben' }];
  const svc = createCommunityService({
    b2Ready: () => true, webpush,
    getJson: async key => structuredClone(files.get(key) ?? null), putJson: async (key, value) => { files.set(key, structuredClone(value)); },
    listUsers: async () => structuredClone(users), userOf: async req => users.find(u => u.email === req.headers.authorization) || null,
    json: (res, code, body) => { res.code = code; res.body = body; }, readBody: async req => req.body || {}, cors: () => ({}), now: () => Date.now()
  });
  const call = async (who, method, path, body) => { const res = {}; await svc.handle({ method, headers: { authorization: who }, body }, res, new URL('/api/community' + path, 'http://x')); return res; };
  return { call, sent };
}

test('without VAPID keys the server says push is off and refuses registrations', async () => {
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY;
  const s = setup({});
  assert.deepEqual((await s.call(B, 'GET', '/push/key')).body, { configured: false, publicKey: '' });
  assert.equal((await s.call(B, 'POST', '/push/subscribe', { subscription: device })).code, 503);
});

test('a registered phone gets a push when it is offline and someone sends a friend request', async () => {
  const s = setup({ VAPID_PUBLIC_KEY: 'pubkey', VAPID_PRIVATE_KEY: 'privkey' });
  assert.deepEqual((await s.call(B, 'GET', '/push/key')).body, { configured: true, publicKey: 'pubkey' });
  assert.equal((await s.call(B, 'POST', '/push/subscribe', { subscription: { endpoint: 'http://bad' } })).code, 400);
  assert.equal((await s.call(B, 'POST', '/push/subscribe', { subscription: device })).code, 200);
  await s.call(A, 'POST', '/friends/requests', { userId: uid(B) });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].sub.endpoint, device.endpoint);
  assert.equal(s.sent[0].payload.url, 'community.html');
  await s.call(B, 'POST', '/push/unsubscribe', { endpoint: device.endpoint });
  await s.call(A, 'DELETE', '/friends/requests/' + uid(B)).catch(() => {});
});
