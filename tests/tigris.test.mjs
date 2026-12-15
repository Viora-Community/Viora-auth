import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseFallback, createFailover, createTigrisClient, tigrisInventory } from '../b2.js';

const env = { TIGRIS_ACCESS_KEY_ID: 'tid_x', TIGRIS_SECRET_ACCESS_KEY: 'tsec_y', TIGRIS_BUCKET: 'viora' };

test('no TIGRIS_ variables means no Tigris', () => {
  assert.equal(createTigrisClient({}), null);
  assert.deepEqual(createTigrisClient({ TIGRIS_BUCKET: 'viora' }).missing, ['TIGRIS_ACCESS_KEY_ID', 'TIGRIS_SECRET_ACCESS_KEY']);
});

test('Tigris requests put the bucket in the host name', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { seen.push([init.method, url, init.headers.Authorization]); return new Response('{}', { status: 200 }); });
  await createTigrisClient(env).raw('GET', 'users/a.json');
  assert.equal(seen[0][1], 'https://viora.t3.storage.dev/users/a.json');
  assert.match(seen[0][2], /Credential=tid_x\/\d{8}\/auto\/s3\//);
});

function setup() {
  const store = new Map(), state = { primary: 200 };
  const secondary = {
    name: 'Tigris', missing: [], requireSeed: true, deleteMarker: async k => { store.delete(k); }, list: async () => ({ keys: [] }),
    raw: async (method, key, body) => {
      if (method === 'PUT') { store.set(key, body); return new Response(null, { status: 200 }); }
      if (method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
      return store.has(key) ? new Response(method === 'HEAD' ? null : store.get(key), { status: 200 }) : new Response(null, { status: 404 });
    }
  };
  const files = { 'users/a.json': '{"n":1}' };
  const f = createFailover({
    env: {}, secondary, log: { error() {}, log() {} },
    primarySend: async (method, key) => new Response(state.primary === 200 ? files[key] ?? '' : '', { status: state.primary !== 200 ? state.primary : files[key] ? 200 : 404 }),
    primaryList: async () => ({ keys: Object.keys(files), truncated: false })
  });
  return { f, store, state };
}
const settled = async f => { while (f.status().existingDataCopy.running) await new Promise(r => setTimeout(r, 5)); };

test('a copied standby file is not served after the primary goes down', async () => {
  const { f, store, state } = setup();
  await f.seedSecondary(); await settled(f);
  assert.ok(store.has('users/a.json'), 'the copy is stored on Tigris');
  state.primary = 503;
  await assert.rejects(f.get('users/a.json'), /not written during the outage/);
  await f.purge('users/a.json');
  assert.equal(store.has('users/a.json'), false);
});

test('a save made during an outage is read from Tigris', async () => {
  const { f, store, state } = setup();
  state.primary = 403;
  const saved = await f.put('users/new.json', '{"n":2}');
  assert.equal(saved.stored, 'secondary');
  assert.equal(await (await f.get('users/new.json')).response.text(), '{"n":2}');
  assert.ok(store.has('users/new.json'));
});

test('the admin view lists Tigris files without exposing the keys', async t => {
  assert.equal((await tigrisInventory({}, null)).configured, false);
  t.mock.method(globalThis, 'fetch', async () => new Response('<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>n2</NextContinuationToken><Contents><Key>users/a.json</Key><Size>12</Size><LastModified>2026-12-14T00:00:00Z</LastModified></Contents></ListBucketResult>', { status: 200 }));
  const out = await tigrisInventory({ prefix: 'users/' }, createTigrisClient(env));
  assert.equal(out.objects[0].key, 'users/a.json');
  assert.equal(out.objects[0].size, 12);
  assert.equal(out.nextCursor, 'n2');
  assert.doesNotMatch(JSON.stringify(out), /tid_x|tsec_y/);
});

test('the secondary Backblaze account comes before Tigris', () => {
  const primary = { keyId: 'p', bucket: 'main', endpoint: 'https://s3.us-west-004.backblazeb2.com' };
  const tigris = { TIGRIS_ACCESS_KEY_ID: 'a', TIGRIS_SECRET_ACCESS_KEY: 'b', TIGRIS_BUCKET: 'c' };
  const second = { B2_SECONDARY_KEY_ID: 's', B2_SECONDARY_APP_KEY: 'k', B2_SECONDARY_BUCKET: 'backup', B2_SECONDARY_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com' };
  assert.equal(chooseFallback({ ...tigris, ...second }, primary).envPrefix, 'B2_SECONDARY_');
  assert.equal(chooseFallback(tigris, primary).name, 'Tigris');
  assert.equal(chooseFallback({ ...tigris, ...second, B2_SECONDARY_ENABLED: 'false' }, primary).name, 'Tigris');
  assert.equal(chooseFallback({ ...tigris, ...second, B2_SECONDARY_KEY_ID: 'p' }, primary).name, 'Tigris');
});
