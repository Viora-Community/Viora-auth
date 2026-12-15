import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCommunityService } from '../community.js';
import { createPeopleList } from '../community-people.js';

const uid = email => createHash('sha256').update(email).digest('hex').slice(0, 24);
const [A, B, C] = ['a@x.com', 'b@x.com', 'c@x.com'];

function setup(users = [{ email: A, name: 'Ann' }, { email: B, name: 'Ben' }, { email: C, name: 'Cat' }]) {
  const files = new Map();
  const state = { failReads: false, clock: Date.now() };
  const svc = createCommunityService({
    b2Ready: () => true,
    getJson: async key => { if (state.failReads) throw new Error('B2 GET 500'); await new Promise(r => setTimeout(r, 1)); return structuredClone(files.get(key) ?? null); },
    putJson: async (key, value) => { await new Promise(r => setTimeout(r, 1)); files.set(key, structuredClone(value)); },
    listUsers: async () => structuredClone(users),
    userOf: async req => users.find(u => u.email === req.headers.authorization) || null,
    json: (res, code, body) => { res.code = code; res.body = body; },
    readBody: async req => req.body || {}, cors: () => ({}), now: () => state.clock
  });
  const call = async (who, method, path, body) => {
    const res = {};
    await svc.handle({ method, headers: { authorization: who }, body }, res, new URL('/api/community' + path, 'http://x'));
    return res;
  };
  const boot = async who => (await call(who, 'GET', '/bootstrap')).body;
  const add = (from, to) => call(from, 'POST', '/friends/requests', { userId: uid(to) });
  return { call, boot, add, users, files, state };
}
const names = list => list.map(x => x.name).sort();

test('two requests to one person at the same moment are both kept', async () => {
  const s = setup();
  await Promise.all([s.add(A, C), s.add(B, C)]);
  assert.deepEqual(names((await s.boot(C)).requests.incoming), ['Ann', 'Ben']);
});

test('adding someone who already asked you makes you friends', async () => {
  const s = setup();
  await s.add(A, B);
  assert.equal((await s.add(B, A)).body.accepted, true);
  assert.deepEqual(names((await s.boot(A)).friends), ['Ben']);
  assert.deepEqual(names((await s.boot(B)).friends), ['Ann']);
  assert.equal((await s.boot(A)).requests.outgoing.length, 0);
});

test('a storage failure never overwrites friends', async () => {
  const s = setup();
  await s.add(A, B); await s.call(B, 'POST', `/friends/requests/${uid(A)}/accept`);
  s.state.clock += 10 * 60e3; s.state.failReads = true;
  assert.equal((await s.add(A, C)).code, 503);
  s.state.failReads = false;
  assert.deepEqual(names((await s.boot(A)).friends), ['Ben']);
});

test('blocking removes the pending request on both sides', async () => {
  const s = setup();
  await s.add(A, B);
  await s.call(A, 'POST', '/block/' + uid(B));
  assert.equal((await s.boot(B)).requests.incoming.length, 0);
  assert.notEqual((await s.call(B, 'POST', `/friends/requests/${uid(A)}/accept`)).code, 200);
});

test('a new account can be found and a direct message keeps the other name', async () => {
  const s = setup();
  await s.call(A, 'GET', '/users?q=ben');
  s.users.push({ email: 'd@x.com', name: 'Dee' }); s.state.clock += 20e3;
  assert.equal((await s.call(A, 'GET', '/users?q=dee')).body.users[0].name, 'Dee');
  await s.add(A, B); await s.call(B, 'POST', `/friends/requests/${uid(A)}/accept`);
  const dm = (await s.call(A, 'POST', '/dms', { userId: uid(B), memberIds: [uid(B)], type: 'dm' })).body.conversation;
  assert.equal((await s.call(B, 'GET', `/dms/${dm.id}/messages`)).body.conversation.name, 'Ann');
});

test('everyone who signed up is listed without searching, by name only', async () => {
  const users = [{ email: A, name: 'Ann' }, ...Array.from({ length: 60 }, (_, i) => ({ email: `p${i}@x.com`, name: 'Person ' + String(i).padStart(2, '0') }))];
  const s = setup(users);
  const first = (await s.call(A, 'GET', '/users?q=')).body;
  assert.equal(first.total, 60); assert.equal(first.users.length, 50); assert.equal(first.hasMore, true);
  assert.ok(!JSON.stringify(first).includes('@x.com'));
  assert.equal((await s.call(A, 'GET', '/users?q=&offset=50')).body.users.length, 10);
  assert.equal((await s.call(A, 'GET', '/users?q=x.com')).body.total, 0);
  assert.equal((await s.call(A, 'GET', '/users?q=p7@x.com')).body.total, 1);
});

test('the people list survives a failed read and drops deleted accounts', async () => {
  const files = new Map([['users/1', { email: A, name: 'Ann' }], ['users/2', { email: B, name: 'Ben' }]]);
  let fail = false, clock = 0;
  const people = createPeopleList({ listKeys: async () => ({ keys: [...files.keys()] }), getJson: async k => { if (fail) throw new Error('B2'); return files.get(k); }, now: () => clock });
  assert.equal((await people()).length, 2);
  fail = true; clock = 3600e3;
  assert.equal((await people()).length, 2);
  files.delete('users/2');
  assert.deepEqual(names(await people()), ['Ann']);
});

test('a message waits on the server until the other person saves it', async () => {
  const s = setup();
  await s.add(A, B); await s.call(B, 'POST', `/friends/requests/${uid(A)}/accept`);
  await s.call(A, 'POST', '/relay', { kind: 'message', scopeType: 'dm', to: uid(B), message: { id: 'm1', content: 'hi' } });
  const inbox = (await s.call(B, 'GET', '/relay')).body.items;
  assert.equal(inbox[0].message.content, 'hi'); assert.equal(inbox[0].from.name, 'Ann');
  await s.call(B, 'POST', '/relay/ack', { ids: [inbox[0].id] });
  assert.equal((await s.call(B, 'GET', '/relay')).body.items.length, 0);
  assert.ok(!(s.files.get(`community/inbox/${uid(B)}.json`)?.items || []).some(item => JSON.stringify(item).includes('hi')));
  assert.equal((await s.call(A, 'POST', '/relay', { kind: 'message', scopeType: 'dm', to: uid(C), message: { id: 'm2', content: 'yo' } })).code, 403);
});

test('anyone signed up can be invited, and only members can post to a community', async () => {
  const s = setup();
  const c = (await s.call(A, 'POST', '/communities', { name: 'Club' })).body.community;
  await s.call(A, 'POST', `/communities/${c.id}/invite`, { userId: uid(B) });
  const invite = (await s.call(B, 'GET', '/relay')).body.items[0];
  assert.equal(invite.kind, 'invite');
  const post = { kind: 'message', scopeType: 'channel', communityId: c.id, scopeId: c.channels[0].id, message: { id: 'm1', content: 'hello' } };
  assert.equal((await s.call(B, 'POST', '/relay', post)).code, 403);
  await s.call(B, 'POST', '/invites/join', { code: invite.code });
  assert.equal((await s.call(B, 'POST', '/relay', post)).body.delivered, 1);
  assert.equal((await s.call(A, 'GET', '/relay')).body.items[0].message.content, 'hello');
});
