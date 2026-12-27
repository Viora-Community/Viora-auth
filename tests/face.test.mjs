import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './passkey-harness.mjs';

const face = seed => Array.from({ length: 128 }, (_, i) => Math.sin(seed * (i + 1)) / 8);
const near = v => v.map(n => n + 0.005);
const mine = face(1), stranger = face(2);
const samples = [mine, near(mine), mine];

async function signUp(s, email = 'face@example.com') {
  const r = await s.call('/api/auth/signup', { body: { email, password: 'first password', terms: true } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}
async function start(env) {
  const server = await startServer({ fake: false, env });
  const call = async (path, { token, body } = {}) => {
    const res = await fetch(server.base + path, { method: body ? 'POST' : 'GET', headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  return { ...server, call };
}
const enrol = (s, token, extra = {}) => s.call('/api/account/face', { token, body: { samples, consent: true, password: 'first password', ...extra } });

test('face sign-in needs the password and consent to set up, then the device key and a matching face', async () => {
  const s = await start();
  try {
    const token = await signUp(s);
    assert.equal((await s.call('/api/account/face')).status, 401);
    assert.equal((await enrol(s, token, { password: 'wrong' })).status, 403);
    assert.equal((await enrol(s, token, { consent: false })).status, 400);
    assert.equal((await enrol(s, token, { samples: [mine, stranger, mine] })).status, 400);
    const made = await enrol(s, token);
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const { deviceKey } = made.data;
    assert.equal(made.data.devices[0].template, undefined);
    const stored = [...s.objects.values()].map(String).join('\n');
    assert.ok(!stored.includes(deviceKey) && !stored.includes(String(mine[0])), 'neither the key nor the template is stored in the clear');

    const signIn = body => s.call('/api/auth/face', { body: { email: 'face@example.com', deviceKey, sample: near(mine), ...body } });
    const ok = await signIn();
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal((await s.call('/api/account/face', { token: ok.data.token })).status, 200);
    assert.equal((await signIn({ deviceKey: 'someone-elses' })).status, 401, 'a face without the device key is refused');
    assert.equal((await signIn({ sample: stranger })).status, 401);
    assert.equal((await signIn({ sample: [1, 2, 3] })).status, 400);
  } finally { s.stop(); }
});

test('five misses pause the device, even for the right face', async () => {
  const s = await start();
  try {
    const token = await signUp(s);
    const { deviceKey } = (await enrol(s, token)).data;
    const signIn = sample => s.call('/api/auth/face', { body: { email: 'face@example.com', deviceKey, sample } });
    for (let i = 0; i < 5; i++) assert.equal((await signIn(stranger)).status, 401);
    assert.equal((await signIn(mine)).status, 429);
  } finally { s.stop(); }
});

test('removing a device or signing out other devices ends face sign-in; admins cannot use it', async () => {
  const s = await start({ ADMIN_EMAILS: 'boss@example.com' });
  try {
    const token = await signUp(s);
    const signIn = deviceKey => s.call('/api/auth/face', { body: { email: 'face@example.com', deviceKey, sample: mine } });
    const first = (await enrol(s, token)).data;
    assert.equal((await s.call('/api/account/face/remove', { token, body: { id: first.deviceId, password: 'first password' } })).status, 200);
    assert.equal((await signIn(first.deviceKey)).status, 401);
    const second = (await enrol(s, token)).data;
    assert.equal((await s.call('/api/account/sessions/revoke-others', { token, body: {} })).status, 200);
    assert.equal((await signIn(second.deviceKey)).status, 401);
    assert.equal((await enrol(s, await signUp(s, 'boss@example.com'))).status, 403);
  } finally { s.stop(); }
});
