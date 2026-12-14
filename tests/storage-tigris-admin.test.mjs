import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorageTester, createTigrisTestClient } from '../storage-test.js';

function fakeTigris() {
  const store = new Map();
  return {
    store,
    describe: () => ({ bucket: 'viora', endpoint: 'https://t3.storage.dev' }),
    missing: [],
    raw: async (method, key, body) => {
      if (method === 'PUT') { store.set(key, Buffer.from(body)); return new Response(null, { status: 200 }); }
      if (method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
      if (key) return store.has(key) ? new Response(store.get(key), { status: 200 }) : new Response(null, { status: 404 });
      return new Response('<ListBucketResult/>', { status: 200 });
    },
    async deleteTestObject(key) {
      if (!/^_viora-storage-test\/[a-z0-9-]+\.txt$/.test(key)) throw new Error('Refusing to delete a non-test object');
      store.delete(key);
      return 204;
    }
  };
}

test('storage accounts always include Tigris and name its missing variables', () => {
  const accounts = createStorageTester({ env: {}, clients: {} }).overview();
  const tigris = accounts.find(a => a.id === 'tigris');
  assert.ok(tigris, 'Tigris card is listed');
  assert.equal(tigris.label, 'Tigris (fallback)');
  assert.equal(tigris.configured, false);
  assert.deepEqual(tigris.missing, ['TIGRIS_ACCESS_KEY_ID', 'TIGRIS_SECRET_ACCESS_KEY', 'TIGRIS_BUCKET']);
});

test('storage accounts show Tigris info when configured and warn only when it is half set up', () => {
  const env = { TIGRIS_ACCESS_KEY_ID: 'tid_x', TIGRIS_SECRET_ACCESS_KEY: 'tsec_y', TIGRIS_BUCKET: 'viora' };
  const tigris = createStorageTester({ env, clients: { tigris: fakeTigris() } }).overview().find(a => a.id === 'tigris');
  assert.equal(tigris.configured, true);
  assert.deepEqual(tigris.info, { bucket: 'viora', endpoint: 'https://t3.storage.dev' });
  assert.equal(tigris.warning, '');

  const partial = createStorageTester({ env: { TIGRIS_BUCKET: 'viora' }, clients: {} }).overview().find(a => a.id === 'tigris');
  assert.equal(partial.configured, false);
  assert.match(partial.warning, /Some TIGRIS_ variables are set/);
});

test('a rejected Tigris key or bucket is traced to the Render variable to fix', async () => {
  const env = { TIGRIS_ACCESS_KEY_ID: 'tid_x', TIGRIS_SECRET_ACCESS_KEY: 'tsec_y', TIGRIS_BUCKET: 'viora' };
  const refused = fakeTigris();
  refused.raw = async () => new Response('<Error><Code>InvalidAccessKeyId</Code><Message>The key does not exist.</Message></Error>', { status: 403 });
  const badKey = await createStorageTester({ env, clients: { tigris: refused } }).diagnose('tigris');
  assert.equal(badKey.ok, false);
  assert.deepEqual(badKey.toFix, ['TIGRIS_ACCESS_KEY_ID / TIGRIS_SECRET_ACCESS_KEY']);
  assert.ok(!JSON.stringify(badKey).includes('tsec_y'), 'the secret is not returned');

  const noBucket = fakeTigris();
  noBucket.raw = async () => new Response('<Error><Code>NoSuchBucket</Code><Message>The bucket does not exist.</Message></Error>', { status: 404 });
  const badBucket = await createStorageTester({ env, clients: { tigris: noBucket } }).diagnose('tigris');
  assert.equal(badBucket.ok, false);
  assert.deepEqual(badBucket.toFix, ['TIGRIS_BUCKET']);
});

test('the Tigris card can run the full upload, download, integrity and delete test', async () => {
  const tigris = fakeTigris();
  const result = await createStorageTester({ env: {}, clients: { tigris } }).test('tigris', 'full');
  assert.equal(result.ok, true, JSON.stringify(result.results));
  assert.deepEqual(result.results.map(r => r.name), ['bucketAccess', 'upload', 'download', 'integrity', 'deleteTestFile']);
  assert.equal([...tigris.store.keys()].some(key => key.startsWith('_viora-storage-test/')), false, 'test file is deleted');
});

test('Tigris configuration check reports missing variables, then passes when all are set', async () => {
  const missing = await createStorageTester({ env: {}, clients: {} }).diagnose('tigris');
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.toFix, ['TIGRIS_ACCESS_KEY_ID', 'TIGRIS_SECRET_ACCESS_KEY', 'TIGRIS_BUCKET']);

  const env = { TIGRIS_ACCESS_KEY_ID: 'tid_x', TIGRIS_SECRET_ACCESS_KEY: 'tsec_y', TIGRIS_BUCKET: 'viora' };
  const ok = await createStorageTester({ env, clients: { tigris: fakeTigris() } }).diagnose('tigris');
  assert.equal(ok.ok, true, JSON.stringify(ok.checks));
  assert.ok(ok.checks.some(c => c.setting === 'Live bucket access' && c.status === 'ok'));
});

test('a Tigris outage is not blamed on a saved variable', async () => {
  const env = { TIGRIS_ACCESS_KEY_ID: 'tid_x', TIGRIS_SECRET_ACCESS_KEY: 'tsec_y', TIGRIS_BUCKET: 'viora' };
  const down = fakeTigris();
  down.raw = async () => new Response('<Error><Code>ServiceUnavailable</Code><Message>Try later.</Message></Error>', { status: 503 });
  const outage = await createStorageTester({ env, clients: { tigris: down } }).diagnose('tigris');
  assert.equal(outage.ok, false);
  assert.deepEqual(outage.toFix, []);
  assert.ok(outage.checks.some(c => c.setting === 'Live bucket access' && c.status === 'wrong' && /not available right now/.test(c.message)));
});

test('the Tigris test helper refuses to delete a real object', async () => {
  const client = createTigrisTestClient({});
  await assert.rejects(client.deleteTestObject('users/a.json'), /Refusing to delete a non-test object/);
});
