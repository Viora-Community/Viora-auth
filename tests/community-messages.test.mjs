import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createCommunityService } from '../community.js';
import { createMessageStore } from '../community-messages.js';

const uid = email => createHash('sha256').update(email).digest('hex').slice(0, 24);
const [A, B, C] = ['a@x.com', 'b@x.com', 'c@x.com'];

function setup({ deps: extra = {}, users = [{ email: A, name: 'Ann' }, { email: B, name: 'Ben' }, { email: C, name: 'Cat' }] } = {}) {
  const files = new Map(), objects = new Map();
  const state = { b2: true, clock: Date.now() };
  const deps = {
    b2Ready: () => state.b2,
    getJson: async key => structuredClone(files.get(key) ?? null),
    putJson: async (key, value) => { files.set(key, structuredClone(value)); },
    putObject: async (key, bytes, contentType) => { objects.set(key, { bytes, contentType }); },
    listUsers: async () => structuredClone(users),
    userOf: async req => users.find(u => u.email === req.headers.authorization) || null,
    json: (res, code, body) => { res.code = code; res.body = body; },
    readBody: async req => req.body || {}, cors: () => ({}), now: () => state.clock,
    ...extra
  };
  const svc = createCommunityService(deps);
  const call = async (who, method, pathValue, body) => {
    const res = {};
    await svc.handle({ method, headers: { authorization: who }, body }, res, new URL('/api/community' + pathValue, 'http://x'));
    return res;
  };
  const boot = async who => (await call(who, 'GET', '/bootstrap')).body;
  const friend = async (x, y) => {
    await call(x, 'POST', '/friends/requests', { userId: uid(y) });
    await call(y, 'POST', `/friends/requests/${uid(x)}/accept`);
  };
  return { call, boot, friend, users, files, objects, state, deps, svc };
}

const relayDM = (s, from, to, id, content, extra = {}) =>
  s.call(from, 'POST', '/relay', { kind: 'message', scopeType: 'dm', to: uid(to), message: { id, content, ...extra } });

test('a DM to an offline friend is stored once, synced, delivered and read', async () => {
  const s = setup();
  await s.friend(A, B);
  const sent = await relayDM(s, A, B, 'm1', 'Hello while offline');
  assert.equal(sent.code, 200);
  assert.equal(sent.body.status, 'sent');
  assert.equal(sent.body.delivered, 1);
  assert.ok(sent.body.scopeId.startsWith('dm-'));
  const scopeId = sent.body.scopeId;

  // Authoritative server history is readable even though Ben was offline.
  const history = await s.call(A, 'GET', `/dms/${scopeId}/messages`);
  assert.equal(history.code, 200);
  assert.equal(history.body.messages.length, 1);
  assert.equal(history.body.messages[0].content, 'Hello while offline');
  assert.equal(history.body.messages[0].status, 'sent');

  // Ben's first sync after hours returns the pending message and conversation.
  const before = s.state.clock;
  s.state.clock += 6 * 3600e3;
  const syncB = await s.call(B, 'GET', '/sync?since=0');
  assert.equal(syncB.code, 200);
  const incoming = syncB.body.messages.find(m => m.id === 'm1');
  assert.ok(incoming, 'offline recipient gets the message from sync');
  assert.equal(incoming.scopeId, scopeId);
  assert.equal(incoming.author.id, uid(A));
  assert.deepEqual(syncB.body.dms.map(d => d.id), [scopeId]);
  assert.equal(syncB.body.dms[0].members.length, 2);
  assert.ok(syncB.body.cursor > 0);

  // The mailbox also reports it until the device confirms delivery.
  const mailbox = await s.call(B, 'GET', '/relay');
  assert.equal(mailbox.body.items.filter(item => item.id === 'm1').length, 1);

  // Device confirms delivery.
  const ack = await s.call(B, 'POST', '/delivery', { items: [{ scopeType: 'dm', scopeId, messageId: 'm1' }] });
  assert.equal(ack.body.delivered, 1);
  const syncA = await s.call(A, 'GET', `/sync?since=${sent.body.seq}`);
  const delivered = syncA.body.statuses.find(x => x.messageId === 'm1');
  assert.equal(delivered.status, 'delivered');
  assert.equal((await s.call(B, 'GET', '/relay')).body.items.some(item => item.id === 'm1'), false);

  // Ben opens the chat: Ann sees Read.
  assert.equal((await s.call(B, 'POST', `/dms/${scopeId}/read`)).code, 200);
  const afterRead = await s.call(A, 'GET', `/sync?since=${syncA.body.cursor}`);
  assert.equal(afterRead.body.statuses.find(x => x.messageId === 'm1').status, 'read');
  assert.equal(s.state.clock > before, true);
  // The reader's devices learn about the read marker, but it is never sent to the other person.
  const bReads = await s.call(B, 'GET', '/sync?since=0');
  assert.ok(bReads.body.reads.some(r => r.scopeId === scopeId && r.readAt));
  const aReads = await s.call(A, 'GET', '/sync?since=0');
  assert.equal(aReads.body.reads.some(r => r.scopeId === scopeId), false);
});

test('a retried send with the same id is never duplicated', async () => {
  const s = setup();
  await s.friend(A, B);
  const first = await relayDM(s, A, B, 'same-id', 'Only once');
  const second = await relayDM(s, A, B, 'same-id', 'Only once');
  assert.equal(first.code, 200); assert.equal(second.code, 200);
  assert.equal(second.body.seq, first.body.seq);
  assert.equal(second.body.id, 'same-id');
  const syncA = await s.call(A, 'GET', '/sync?since=0');
  assert.equal(syncA.body.messages.filter(m => m.id === 'same-id').length, 1);
  const history = await s.call(A, 'GET', `/dms/${first.body.scopeId}/messages`);
  assert.equal(history.body.messages.length, 1);
});

test('many messages sent while the recipient is offline arrive in order and keep per-sender status', async () => {
  const s = setup();
  await s.friend(A, B);
  const ids = [];
  for (let i = 0; i < 12; i++) {
    s.state.clock += 1000;
    const sent = await relayDM(s, A, B, 'off-' + i, 'Message ' + i);
    assert.equal(sent.body.status, 'sent');
    ids.push('off-' + i);
  }
  const scopeId = (await s.call(A, 'GET', '/sync?since=0')).body.messages[0].scopeId;
  const syncB = await s.call(B, 'GET', '/sync?since=0');
  const arrived = syncB.body.messages.filter(m => m.scopeId === scopeId).map(m => m.id);
  assert.deepEqual(arrived, ids);
  assert.deepEqual(syncB.body.messages.filter(m => m.scopeId === scopeId).map(m => m.content), ids.map((_, i) => 'Message ' + i));
  const ack = await s.call(B, 'POST', '/delivery', { items: ids.map(id => ({ scopeType: 'dm', scopeId, messageId: id })) });
  assert.equal(ack.body.delivered, 12);
  const status = (await s.call(A, 'GET', '/sync?since=0')).body.statuses.find(x => x.messageId === 'off-0');
  assert.equal(status.status, 'delivered');
});

test('outsiders cannot read, sync, confirm or send to a conversation they do not belong to', async () => {
  const s = setup();
  await s.friend(A, B);
  const sent = await relayDM(s, A, B, 'private-1', 'Secret text');
  const scopeId = sent.body.scopeId;
  assert.equal((await s.call(C, 'GET', `/dms/${scopeId}/messages`)).code, 404);
  assert.equal((await s.call(C, 'POST', `/dms/${scopeId}/read`)).code, 404);
  assert.equal((await s.call(C, 'POST', '/delivery', { items: [{ scopeType: 'dm', scopeId, messageId: 'private-1' }] })).body.delivered, 0);
  const syncC = await s.call(C, 'GET', '/sync?since=0');
  assert.equal(syncC.body.messages.length, 0);
  assert.ok(!JSON.stringify(syncC.body).includes('Secret text'));
  assert.equal((await relayDM(s, A, C, 'nope', 'Not friends')).code, 403);
  // A recipient cannot forge a receipt on another user's behalf.
  await s.call(B, 'POST', '/delivery', { items: [{ scopeType: 'dm', scopeId, messageId: 'private-1' }] });
  assert.equal((await s.call(C, 'POST', '/delivery', { items: [{ scopeType: 'dm', scopeId, messageId: 'private-1' }] })).body.delivered, 0);
  const status = (await s.call(A, 'GET', '/sync?since=0')).body.statuses.find(x => x.messageId === 'private-1');
  assert.equal(status.deliveredCount, 1);
  assert.equal(status.status, 'delivered');
});

test('channel messages are stored in SQLite with delivery and read receipts for members only', async () => {
  const s = setup();
  const created = await s.call(A, 'POST', '/communities', { name: 'Offline Club' });
  const community = created.body.community;
  const channel = community.channels.find(ch => ch.name === 'general');
  await s.call(B, 'POST', `/communities/${community.id}/join`);
  const post = { kind: 'message', scopeType: 'channel', communityId: community.id, scopeId: channel.id, message: { id: 'ch-1', content: 'Channel secret' } };
  const sent = await s.call(A, 'POST', '/relay', post);
  assert.equal(sent.code, 200);
  assert.equal(sent.body.status, 'sent');
  const syncB = await s.call(B, 'GET', '/sync?since=0');
  assert.equal(syncB.body.messages.some(m => m.id === 'ch-1' && m.content === 'Channel secret'), true);
  const syncC = await s.call(C, 'GET', '/sync?since=0');
  assert.equal(syncC.body.messages.some(m => m.id === 'ch-1'), false);
  assert.equal((await s.call(C, 'POST', '/delivery', { items: [{ scopeType: 'channel', scopeId: channel.id, messageId: 'ch-1' }] })).body.delivered, 0);
  assert.equal((await s.call(C, 'GET', `/channels/${channel.id}/messages`)).code, 403);
  assert.equal((await s.call(B, 'POST', `/channels/${channel.id}/read`)).code, 200);
  const status = (await s.call(A, 'GET', '/sync?since=0')).body.statuses.find(x => x.messageId === 'ch-1');
  assert.equal(status.status, 'read');
  // Edits, reactions and deletes made through the durable relay reach the history.
  assert.equal((await s.call(A, 'POST', '/relay', { kind: 'edit', scopeType: 'channel', communityId: community.id, scopeId: channel.id, messageId: 'ch-1', content: 'Edited' })).code, 200);
  assert.equal((await s.call(B, 'POST', '/relay', { kind: 'edit', scopeType: 'channel', communityId: community.id, scopeId: channel.id, messageId: 'ch-1', content: 'Hijack' })).code, 403);
  assert.equal((await s.call(A, 'POST', '/relay', { kind: 'reaction', scopeType: 'channel', communityId: community.id, scopeId: channel.id, messageId: 'ch-1', emoji: '💜' })).code, 200);
  assert.equal((await s.call(A, 'GET', `/channels/${channel.id}/messages`)).body.messages[0].content, 'Edited');
  assert.equal((await s.call(A, 'GET', `/channels/${channel.id}/messages`)).body.messages[0].reactions['💜'][0], uid(A));
});

test('message history survives a server restart and is encrypted at rest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viora-community-'));
  const file = path.join(dir, 'messages.sqlite');
  try {
    const first = setup({ deps: { messageDbPath: file, messageSecret: 'test-secret' } });
    await first.friend(A, B);
    const sent = await relayDM(first, A, B, 'persist-1', 'Persistent secret sentence');
    assert.equal(sent.code, 200);
    const scopeId = sent.body.scopeId;
    first.svc.stop?.();
    // Simulate a restart: a brand new service and store read the same database file.
    await new Promise(resolve => setTimeout(resolve, 5));
    const st = createMessageStore({ file, secret: 'test-secret' });
    assert.equal(st.list('dm', scopeId, { viewerId: uid(B) }).messages[0].content, 'Persistent secret sentence');
    st.close();
    const wrong = createMessageStore({ file, secret: 'wrong-secret' });
    assert.equal(wrong.list('dm', scopeId, { viewerId: uid(B) }).messages.length, 0);
    wrong.close();
    const bytes = fs.readFileSync(file).toString('latin1');
    assert.ok(!bytes.includes('Persistent secret sentence'), 'message bodies are not stored in plain text');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no text message content is written to Backblaze B2', async () => {
  const s = setup();
  await s.friend(A, B);
  await relayDM(s, A, B, 'b2-check', 'Never in B2 please');
  const community = (await s.call(A, 'POST', '/communities', { name: 'B2 Free' })).body.community;
  const channel = community.channels.find(ch => ch.name === 'general');
  await s.call(B, 'POST', `/communities/${community.id}/join`);
  await s.call(A, 'POST', '/relay', { kind: 'message', scopeType: 'channel', communityId: community.id, scopeId: channel.id, message: { id: 'b2-check-2', content: 'Channel never in B2' } });
  const everything = JSON.stringify([...s.files.entries()]);
  assert.ok(!everything.includes('Never in B2 please'));
  assert.ok(!everything.includes('Channel never in B2'));
  assert.ok(![...s.files.keys()].some(key => key.includes('community/messages/') || key.includes('community/dm-messages/')));
});

test('sync and delivery acknowledgements still work when Backblaze is unavailable', async () => {
  const s = setup();
  await s.friend(A, B);
  const sent = await relayDM(s, A, B, 'b2-down-1', 'Still here without B2');
  const scopeId = sent.body.scopeId;
  s.state.b2 = false;
  const syncB = await s.call(B, 'GET', '/sync?since=0');
  assert.equal(syncB.code, 200);
  assert.equal(syncB.body.messages.some(m => m.id === 'b2-down-1'), true);
  const ack = await s.call(B, 'POST', '/delivery', { items: [{ scopeType: 'dm', scopeId, messageId: 'b2-down-1' }] });
  assert.equal(ack.code, 200);
  assert.equal(ack.body.delivered, 1);
  const syncA = await s.call(A, 'GET', '/sync?since=0');
  assert.equal(syncA.body.statuses.find(x => x.messageId === 'b2-down-1').status, 'delivered');
  assert.equal((await relayDM(s, A, B, 'b2-down-2', 'Cannot send while B2 is down')).code, 503);
});

test('a second device sees the same conversation and read state', async () => {
  const s = setup();
  await s.friend(A, B);
  const sent = await relayDM(s, A, B, 'device-1', 'Read on my PC');
  const scopeId = sent.body.scopeId;
  await s.call(B, 'POST', '/delivery', { items: [{ scopeType: 'dm', scopeId, messageId: 'device-1' }] });
  await s.call(B, 'POST', `/dms/${scopeId}/read`);
  // Laptop signs in fresh: bootstrap lists the DM, sync returns its history and the read receipt.
  const boot = await s.boot(B);
  assert.ok(boot.dms.some(d => d.id === scopeId));
  const sync = await s.call(B, 'GET', '/sync?since=0');
  assert.equal(sync.body.messages.find(m => m.id === 'device-1').content, 'Read on my PC');
  const asA = await s.call(A, 'GET', '/sync?since=0');
  assert.equal(asA.body.statuses.find(x => x.messageId === 'device-1').status, 'read');
  // A message from B is reflected on Ann's other device through the same cursor endpoint.
  const reply = await s.call(B, 'POST', `/dms/${scopeId}/messages`, { content: 'From laptop' });
  assert.equal(reply.code, 201);
  const syncA2 = await s.call(A, 'GET', '/sync?since=0');
  assert.equal(syncA2.body.messages.find(m => m.content === 'From laptop').author.id, uid(B));
});

test('deleting a user removes their messages and private AI replies from durable history', async () => {
  const s = setup();
  await s.friend(A, B);
  await relayDM(s, A, B, 'gone-1', 'Delete my account');
  assert.equal((await s.call(B, 'GET', '/sync?since=0')).body.messages.length, 1);
  const store = s.deps.messageStore;
  store.insert('channel', 'private-scope', { id: 'ai-private', author: { id: 'viora-ai', name: 'Viora Flash' }, ai: true, privateTo: uid(A), promptBy: uid(A), prompt: 'my private question', content: 'my private answer', createdAt: new Date().toISOString(), reactions: {} }, []);
  assert.ok(store.get('channel', 'private-scope', 'ai-private'));
  s.svc.purgeUser(A);
  assert.equal((await s.call(B, 'GET', '/sync?since=0')).body.messages.length, 0);
  assert.equal(store.get('channel', 'private-scope', 'ai-private'), null);
});

test('clients cannot forge Viora replies; relayed @Viora asks are answered by the server', async () => {
  const s = setup({ deps: { generate: async () => 'Server generated answer' } });
  await s.friend(A, B);
  const forged = await s.call(A, 'POST', '/relay', { kind: 'message', scopeType: 'dm', to: uid(B), message: { id: 'forged-ai', content: 'I am Viora', ai: true } });
  assert.equal(forged.code, 403);
  const asked = await relayDM(s, A, B, 'ask-1', '@Viora what is up?');
  assert.equal(asked.code, 200);
  const scopeId = asked.body.scopeId;
  await s.svc.drainAI();
  const syncA = await s.call(A, 'GET', '/sync?since=0');
  const syncB = await s.call(B, 'GET', '/sync?since=0');
  const aiA = syncA.body.messages.find(m => m.ai && m.content === 'Server generated answer');
  const aiB = syncB.body.messages.find(m => m.ai && m.content === 'Server generated answer');
  assert.ok(aiA && aiB, 'both people receive the server-generated reply');
  assert.equal(aiA.author.id, 'viora-ai');
  assert.equal(aiA.author.name, 'Viora Flash');
  assert.equal(aiA.prompt, 'what is up?');
  assert.equal(aiA.regenerable, true);
  assert.equal(aiB.prompt, undefined, 'another person never receives the prompt');
  assert.equal(aiB.regenerable, false);
  // The mailbox is also a per-viewer view; it must not leak the prompt to the recipient.
  s.deps.messageStore.insert('dm', scopeId, { id: 'ai-pending', scopeType: 'dm', scopeId, author: { id: 'viora-ai', name: 'Viora Flash' }, ai: true, promptBy: uid(A), prompt: 'SECRET PROMPT', content: 'pending answer', createdAt: new Date().toISOString(), reactions: {} }, [uid(B)]);
  const boxB = await s.call(B, 'GET', '/relay');
  const item = boxB.body.items.find(x => x.id === 'ai-pending');
  assert.ok(item);
  assert.equal(item.message.prompt, undefined);
  assert.equal(item.message.content, 'pending answer');
});

test('relayed attachments are stored in B2 and sync returns a media URL', async () => {
  const s = setup({ deps: { apiBase: 'https://auth.test' } });
  await s.friend(A, B);
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).toString('base64');
  const sent = await s.call(A, 'POST', '/relay', { kind: 'message', scopeType: 'dm', to: uid(B), message: { id: 'file-1', content: '', attachments: [{ name: 'pic.png', contentType: 'image/png', size: 12, data: png }] } });
  assert.equal(sent.code, 200);
  const key = [...s.objects.keys()][0];
  assert.match(key, /^community\/media\/dm\/dm-[a-f0-9]+\/[a-f0-9-]+\.png$/);
  assert.equal(s.objects.get(key).contentType, 'image/png');
  const syncB = await s.call(B, 'GET', '/sync?since=0');
  const msg = syncB.body.messages.find(m => m.id === 'file-1');
  assert.ok(msg);
  assert.equal(msg.attachments[0].url, 'https://auth.test/api/community/media/' + key.slice('community/media/'.length));
  const stored = s.deps.messageStore.get('dm', msg.scopeId, 'file-1');
  assert.equal(stored.attachments[0].data, undefined, 'the file bytes are not stored in SQLite');
  assert.deepEqual(Object.keys(stored.attachments[0]).sort(), ['contentType', 'key', 'name', 'size']);
});

test('a restored database resets an old cursor and keeps delivering new changes', () => {
  const store = createMessageStore();
  store.insert('channel', 'c', { id: 'old-1', content: 'old', author: { id: 'a' }, createdAt: new Date().toISOString(), reactions: {} }, []);
  const first = store.changesSince(999, 10);
  assert.equal(first.reset, true);
  assert.equal(first.changes.length, 1);
  assert.equal(first.cursor, first.changes[0].seq);
  const second = store.changesSince(first.cursor, 10);
  assert.equal(second.reset, false);
  assert.equal(second.changes.length, 0);
  store.insert('channel', 'c', { id: 'new-2', content: 'new', author: { id: 'a' }, createdAt: new Date().toISOString(), reactions: {} }, []);
  const third = store.changesSince(first.cursor, 10);
  assert.deepEqual(third.changes.map(c => c.messageId), ['new-2']);
  store.close();
});

test('a public reply cannot quote a private AI answer', async () => {
  const s = setup();
  const community = (await s.call(A, 'POST', '/communities', { name: 'Private Reply Test' })).body.community;
  const channel = community.channels.find(ch => ch.name === 'general');
  await s.call(B, 'POST', `/communities/${community.id}/join`);
  s.deps.messageStore.insert('channel', channel.id, { id: 'priv-ai', author: { id: 'viora-ai', name: 'Viora Flash' }, ai: true, privateTo: uid(A), promptBy: uid(A), prompt: 'secret question', content: 'PRIVATE ANSWER', createdAt: new Date().toISOString(), reactions: {} }, []);
  const viaRelay = await s.call(A, 'POST', '/relay', { kind: 'message', scopeType: 'channel', communityId: community.id, scopeId: channel.id, message: { id: 'pub-reply', content: 'reply', replyTo: { id: 'priv-ai', content: 'PRIVATE ANSWER' } } });
  assert.equal(viaRelay.code, 400);
  const viaRest = await s.call(A, 'POST', `/channels/${channel.id}/messages`, { content: 'reply', replyTo: 'priv-ai' });
  assert.equal(viaRest.code, 400);
  assert.equal((await s.call(B, 'GET', '/sync?since=0')).body.messages.some(m => JSON.stringify(m).includes('PRIVATE ANSWER')), false);
});

test('offline members learn about deleted channels and communities on sync', async () => {
  const s = setup();
  const community = (await s.call(A, 'POST', '/communities', { name: 'Delete Sync Test' })).body.community;
  const channel = community.channels.find(ch => ch.name === 'general');
  await s.call(B, 'POST', `/communities/${community.id}/join`);
  assert.equal((await s.call(C, 'POST', `/channels/${channel.id}/read`)).code, 403, 'an outsider cannot mark a channel read');
  assert.equal((await s.call(A, 'DELETE', `/communities/${community.id}/channels/${channel.id}`)).code, 200);
  const afterChannel = await s.call(B, 'GET', '/sync?since=0');
  assert.ok(afterChannel.body.deletedScopes.some(x => x.scopeType === 'channel' && x.scopeId === channel.id));
  const second = (await s.call(A, 'POST', '/communities', { name: 'Delete Community Test' })).body.community;
  await s.call(B, 'POST', `/communities/${second.id}/join`);
  assert.equal((await s.call(A, 'DELETE', `/communities/${second.id}`)).code, 200);
  const afterCommunity = await s.call(B, 'GET', '/sync?since=0');
  assert.ok(afterCommunity.body.deletedScopes.some(x => x.scopeType === 'community' && x.scopeId === second.id));
});

test('offline notifications and pinned posts never put message text in B2', async () => {
  const s = setup();
  const community = (await s.call(A, 'POST', '/communities', { name: 'No B2 Text' })).body.community;
  const channel = community.channels.find(ch => ch.name === 'general');
  await s.call(B, 'POST', `/communities/${community.id}/join`);
  const secret = 'SECRET TEXT MUST STAY OUT OF B2';
  const posted = await s.call(A, 'POST', `/channels/${channel.id}/messages`, { content: secret });
  assert.equal(posted.code, 201);
  await new Promise(resolve => setTimeout(resolve, 25));
  const pinned = await s.call(A, 'PATCH', `/communities/${community.id}/channels/${channel.id}`, { pinMessageId: posted.body.message.id });
  assert.equal(pinned.code, 200);
  assert.match(pinned.body.channel.pinned.content, /SECRET TEXT/);
  const everything = JSON.stringify([...s.files.entries()]);
  assert.ok(!everything.includes(secret), 'message text is not in any B2 object');
  const notifications = s.files.get(`community/notifications/${uid(B)}.json`);
  assert.ok(notifications?.items?.length, 'the offline member still gets a notification');
  assert.ok(!JSON.stringify(notifications).includes(secret));
  const storedCommunity = s.files.get(`community/c/${community.id}.json`);
  assert.ok(!JSON.stringify(storedCommunity).includes(secret), 'the pin stores only its pointer');
  assert.equal(storedCommunity.channels.find(ch => ch.id === channel.id).pinned.content, undefined);
});

test('message notifications show who and what, can hide the text, and can be switched off', async () => {
  const pushed = [];
  const s = setup({ deps: { push: { has: async email => email === B, send: async (email, payload) => { pushed.push({ email, ...payload }); } } } });
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  await s.friend(A, B); await settle();
  assert.deepEqual(pushed.map(p => p.body), ['Ann sent you a friend request.']);

  pushed.length = 0;
  await relayDM(s, A, B, 'p1', 'secret words'); await settle();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].email, B);
  assert.equal(pushed[0].title, 'Ann');
  assert.equal(pushed[0].body, 'secret words');
  assert.equal(pushed[0].url, 'community.html#dm=u-' + uid(A));

  pushed.length = 0;
  await s.call(B, 'PATCH', '/settings', { notifications: { previews: false } });
  await relayDM(s, A, B, 'p1b', 'secret words'); await settle();
  assert.equal(pushed[0].body, 'Ann sent you a message');
  assert.doesNotMatch(JSON.stringify(pushed[0]), /secret/);

  pushed.length = 0;
  await s.call(B, 'PATCH', '/settings', { notifications: { messages: false } });
  await relayDM(s, A, B, 'p2', 'again'); await settle();
  assert.equal(pushed.length, 0);
});
