import test from 'node:test';
import assert from 'node:assert/strict';
import { createShareService, cleanShare, shareKey, MAX_SHARES } from '../shares.js';

const make = () => {
  const db = new Map();
  return { db, s: createShareService({ getJson: async k => db.get(k) ?? null, putJson: async (k, v) => db.set(k, v), deleteObject: async k => db.delete(k), lock: (k, fn) => fn() }) };
};
const chat = { title: 'T', messages: [{ role: 'user', content: 'hi', att: [{ name: 'secret.pdf' }] }, { role: 'system', content: 'x' }, { role: 'assistant', content: 'yo' }] };

test('only the title and message text are stored', async () => {
  const { s, db } = make();
  const { id } = await s.create('a@b.test', chat);
  assert.deepEqual(db.get(shareKey(id)).messages, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }]);
  assert.doesNotMatch(JSON.stringify(await s.read(id)), /secret|a@b/);
});

test('only the owner can turn a link off, and then it is gone', async () => {
  const { s } = make();
  const { id } = await s.create('a@b.test', chat);
  await assert.rejects(s.revoke('other@b.test', id), { status: 404 });
  await s.revoke('a@b.test', id);
  await assert.rejects(s.read(id), { status: 404 });
  await assert.rejects(s.read('../users/x'), { status: 404 });
});

test('empty, oversized and too many are refused', async () => {
  assert.throws(() => cleanShare({ messages: [] }), { status: 400 });
  assert.throws(() => cleanShare({ messages: [{ role: 'user', content: 'x'.repeat(200001) }] }), { status: 413 });
  const { s } = make();
  for (let i = 0; i < MAX_SHARES; i++) await s.create('a@b.test', chat);
  await assert.rejects(s.create('a@b.test', chat), { status: 409 });
});
