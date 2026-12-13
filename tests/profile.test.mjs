import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './passkey-harness.mjs';

async function setup() {
  const server = await startServer({ fake: true });
  const call = async (path, { body, token } = {}) => {
    const r = await fetch(server.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  const signup = async email => (await call('/api/auth/signup', { body: { email, password: 'first password', terms: true } })).data.token;
  return { ...server, call, signup };
}

test('the account stores a bio and photo and another member sees them in Community', async () => {
  const s = await setup();
  try {
    const alice = await s.signup('alice@example.test');
    const bob = await s.signup('bob@example.test');
    const photo = 'https://example.test/alice.png';

    const saved = await s.call('/api/account/profile', { token: alice, body: { name: 'Alice', bio: 'Runner and map maker.', picture: photo } });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.name, 'Alice');
    assert.equal(saved.data.bio, 'Runner and map maker.');
    assert.equal(saved.data.picture, photo);
    assert.equal(saved.data.pictureRemoved, false);

    const verified = await s.call('/api/verify', { token: alice });
    assert.equal(verified.status, 200);
    assert.equal(verified.data.bio, 'Runner and map maker.');
    assert.equal(verified.data.picture, photo);
    assert.equal(verified.data.pictureRemoved, false);

    const search = await s.call('/api/community/users?q=Alice', { token: bob });
    assert.equal(search.status, 200);
    const found = Array.isArray(search.data) ? search.data[0] : (search.data.users || [])[0];
    assert.equal(found.name, 'Alice');
    assert.equal(found.bio, 'Runner and map maker.');
    assert.equal(found.avatar, photo);

    const removed = await s.call('/api/account/profile', { token: alice, body: { name: 'Alice', bio: 'Runner and map maker.', picture: '' } });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.picture, '');
    assert.equal(removed.data.pictureRemoved, true);

    const again = await s.call('/api/community/users?q=Alice', { token: bob });
    const after = Array.isArray(again.data) ? again.data[0] : (again.data.users || [])[0];
    assert.equal(after.avatar, '');
    assert.equal(after.bio, 'Runner and map maker.');
  } finally { s.stop(); }
});

test('a non-image link is rejected and the old name-only update keeps the bio', async () => {
  const s = await setup();
  try {
    const token = await s.signup('profile@example.test');
    assert.equal((await s.call('/api/account/profile', { token, body: { name: 'Profile', bio: 'Hello.', picture: 'javascript:alert(1)' } })).status, 400);
    const kept = await s.call('/api/account/profile', { token, body: { name: 'Profile', bio: 'Hello.' } });
    assert.equal(kept.data.bio, 'Hello.');
    const rename = await s.call('/api/account/profile', { token, body: { name: 'Profile Two' } });
    assert.equal(rename.status, 200);
    assert.equal(rename.data.bio, 'Hello.');
    const record = JSON.parse(s.objects.get([...s.objects.keys()].find(k => k.startsWith('users/'))));
    assert.equal(record.bio, 'Hello.');
    assert.equal(record.name, 'Profile Two');
  } finally { s.stop(); }
});
