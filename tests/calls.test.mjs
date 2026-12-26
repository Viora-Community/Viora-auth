import test from 'node:test';
import assert from 'node:assert/strict';
import { createCallRooms, iceServersFrom, CALL_LIMIT } from '../calls.js';
import { createCommunityService } from '../community.js';
import { createHash } from 'node:crypto';

const uid = email => createHash('sha256').update(email).digest('hex').slice(0, 24);
const [A, B, C] = ['a@x.com', 'b@x.com', 'c@x.com'];
function setup(push = null) {
  const files = new Map(), state = { clock: Date.now() };
  const users = [{ email: A, name: 'Ann' }, { email: B, name: 'Ben' }, { email: C, name: 'Cat' }];
  const svc = createCommunityService({
    b2Ready: () => true, getJson: async k => structuredClone(files.get(k) ?? null), putJson: async (k, v) => { files.set(k, structuredClone(v)); },
    putObject: async () => {}, listUsers: async () => users, userOf: async req => users.find(u => u.email === req.headers.authorization) || null,
    json: (res, code, body) => { res.code = code; res.body = body; }, readBody: async req => req.body || {}, cors: () => ({}), now: () => state.clock, env: {}, push
  });
  const call = async (who, method, path, body) => {
    const res = {};
    await svc.handle({ method, headers: { authorization: who }, body }, res, new URL('/api/community' + path, 'http://x'));
    return res;
  };
  const friend = async (x, y) => { await call(x, 'POST', '/friends/requests', { userId: uid(y) }); await call(y, 'POST', `/friends/requests/${uid(x)}/accept`); };
  return { call, friend, state };
}

test('only friends can call each other, and only they can use the call', async () => {
  const s = setup();
  assert.equal((await s.call(A, 'POST', '/calls/join', { scopeType: 'dm', to: uid(B) })).code, 403);
  await s.friend(A, B);
  const a = (await s.call(A, 'POST', '/calls/join', { scopeType: 'dm', to: uid(B), media: { audio: true } })).body;
  assert.equal(a.peers.length, 0);
  assert.equal((await s.call(C, 'GET', '/calls')).body.calls.length, 0);
  const b = (await s.call(B, 'POST', '/calls/join', { scopeType: 'dm', to: uid(A), media: { audio: true } })).body;
  assert.equal(b.room, a.room);
  assert.deepEqual(b.peers.map(p => p.user.name), ['Ann']);
  const offer = { room: a.room, peerId: b.peerId, to: a.peerId, data: { description: { type: 'offer', sdp: 'v=0' } } };
  assert.equal((await s.call(B, 'POST', '/calls/signal', offer)).code, 200);
  assert.equal((await s.call(C, 'POST', '/calls/signal', offer)).code, 404, 'nobody can speak for someone else');
  assert.equal((await s.call(B, 'POST', '/calls/signal', { ...offer, data: {} })).code, 400);
  await s.call(A, 'POST', '/block/' + uid(B));
  assert.equal((await s.call(B, 'POST', '/calls/ping', { room: b.room, peerId: b.peerId })).code, 403, 'blocking ends the call');
});

test('channel calls are for members only, and silent browsers drop out', async () => {
  const s = setup();
  const c = (await s.call(A, 'POST', '/communities', { name: 'Club', visibility: 'private' })).body.community;
  const where = { scopeType: 'channel', communityId: c.id, scopeId: c.channels[0].id };
  assert.equal((await s.call(A, 'POST', '/calls/join', where)).code, 200);
  assert.equal((await s.call(B, 'POST', '/calls/join', where)).code, 403);
  assert.equal((await s.call(A, 'GET', '/calls')).body.calls[0].peers.length, 1);
  s.state.clock += 60e3;
  assert.equal((await s.call(A, 'GET', '/calls')).body.calls.length, 0);
});

test('a call holds a limited number of people and one device for each', () => {
  const events = [], rooms = createCallRooms({ emit: (ids, name, data) => events.push({ ids, name, data }) });
  const scope = { key: 'channel:x', type: 'channel', audience: [], request: {} };
  for (let i = 0; i < CALL_LIMIT; i++) rooms.join({ id: 'u' + i, name: 'U' }, scope, {});
  assert.throws(() => rooms.join({ id: 'late', name: 'L' }, scope, {}), /full/);
  assert.equal(rooms.join({ id: 'u0', name: 'U' }, scope, {}).peers.length, CALL_LIMIT - 1);
  assert.equal(iceServersFrom({ TURN_URLS: 'turn:t.example', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'p' }).length, 2);
});

test('a direct call rings the other person, then says it was missed only if nobody answered', () => {
  const rang = [], missed = [];
  const rooms = createCallRooms({ emit: () => {}, onRing: r => rang.push(r), onMissed: r => missed.push(r) });
  const scope = { key: 'dm:a|b', type: 'dm', audience: ['a', 'b'] };
  const a = { id: 'a', name: 'Ann' }, b = { id: 'b', name: 'Ben' };
  let one = rooms.join(a, scope, {});
  assert.equal(rang.length, 1);
  assert.equal(rang[0].to, 'b');
  rooms.leave(a, one);
  assert.equal(missed.length, 1);
  one = rooms.join(a, scope, {});
  rooms.decline(b, one);
  rooms.leave(a, one);
  assert.equal(missed.length, 1);
  one = rooms.join(a, scope, {});
  const two = rooms.join(b, scope, {});
  rooms.leave(a, one); rooms.leave(b, two);
  assert.equal(missed.length, 1);
  assert.equal(rang.length, 3);
});

test('a call sends a notification to the other person’s devices', async () => {
  const sent = [];
  const s = setup({ has: async () => true, send: async (email, payload) => sent.push({ email, ...payload }) });
  await s.friend(A, B);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  await settle();
  sent.length = 0;
  const a = (await s.call(A, 'POST', '/calls/join', { scopeType: 'dm', to: uid(B), media: { audio: true } })).body;
  await settle();
  assert.deepEqual([sent[0].email, sent[0].kind, sent[0].title, sent[0].ttl], [B, 'call', 'Ann is calling', 45]);
  assert.match(sent[0].url, /^community\.html#dm=u-.+&call=1$/);
  await s.call(A, 'POST', '/calls/leave', a);
  await settle();
  assert.deepEqual([sent[1].email, sent[1].title, sent[1].tag], [B, 'Missed call', sent[0].tag]);
});

test('an unanswered call alerts again every 10 seconds, and stops when answered, declined or ended', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const person = id => ({ id, name: id });
  const scope = (a, b) => ({ key: 'dm:' + a + b, type: 'dm', audience: [a, b], request: {} });
  const setup = () => { const rang = []; return { rang, rooms: createCallRooms({ emit: () => {}, onRing: (r, info) => rang.push(info.repeat) }) }; };
  const step = n => { for (let i = 0; i < n; i++) t.mock.timers.tick(10e3); };

  const ignored = setup(); ignored.rooms.join(person('a'), scope('a', 'b'), {}); step(10);
  assert.deepEqual(ignored.rang, [false, true, true, true, true]);

  const answered = setup(); answered.rooms.join(person('a'), scope('a', 'b'), {}); step(1);
  answered.rooms.join(person('b'), scope('a', 'b'), {}); step(5);
  assert.equal(answered.rang.length, 2);

  const declined = setup(); const d = declined.rooms.join(person('a'), scope('a', 'b'), {});
  declined.rooms.decline(person('b'), { room: d.room }); step(5);
  assert.equal(declined.rang.length, 1);

  const ended = setup(); const e = ended.rooms.join(person('a'), scope('a', 'b'), {});
  ended.rooms.leave(person('a'), { room: e.room, peerId: e.peerId }); step(5);
  assert.equal(ended.rang.length, 1);
});
