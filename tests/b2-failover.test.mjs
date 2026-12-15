import test from 'node:test';
import assert from 'node:assert/strict';
import { createFailover } from '../b2.js';

/** In-memory fake bucket that answers like the S3 API, with a switch to simulate an outage or a cap. */
function fakeBucket() {
  const objects = new Map();
  let failWith = 0;
  const respond = (status, body = '', type = 'application/octet-stream') => new Response(status === 204 || status === 404 ? null : body, { status, headers: { 'content-type': type } });
  const send = async (method, key, body, _q, contentType) => {
    if (failWith === -1) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (failWith) return respond(failWith, '<Error><Code>AccessDenied</Code></Error>');
    if (method === 'PUT') { objects.set(key, { body: Buffer.from(body), type: contentType }); return respond(200); }
    if (method === 'GET') { const o = objects.get(key); return o ? respond(200, o.body, o.type) : respond(404); }
    if (method === 'DELETE') { objects.delete(key); return respond(204); }
    return respond(400);
  };
  return { objects, send, fail: s => { failWith = s; } };
}

function setup(env = {}) {
  const p = fakeBucket(), s = fakeBucket();
  let clock = 1_000_000;
  const secondary = {
    missing: [], sameAsPrimary: () => false,
    raw: (...a) => s.send(...a),
    deleteMarker: async key => { s.objects.delete(key); },
    get: async key => { const o = s.objects.get(key); return o ? { body: o.body, contentType: o.type } : null; },
    list: async prefix => ({ keys: [...s.objects.keys()].filter(k => k.startsWith(prefix)), truncated: false, nextToken: '' })
  };
  const log = { error() {}, log() {} };
  const make = () => createFailover({ env, primarySend: (...a) => p.send(...a), secondary, log, now: () => clock });
  return { p, s, fo: make(), make, tick: ms => { clock += ms; } };
}
const text = async r => Buffer.from(await r.arrayBuffer()).toString();
const copyToSecondary = (p, s, key) => s.objects.set(key, p.objects.get(key));

test('normal writes go only to the primary', async () => {
  const { p, s, fo } = setup();
  const res = await fo.put('users/a.json', '{"v":1}', 'application/json');
  assert.equal(res.stored, 'primary');
  assert.ok(p.objects.has('users/a.json'));
  assert.ok(!s.objects.has('users/a.json'), 'the secondary is not used while the primary works');
  assert.equal(fo.status().saves.recent.length, 0, 'normal saves do not appear in the fallback log');
  const { response, from } = await fo.get('users/a.json');
  assert.equal(from, 'primary');
  assert.equal(await text(response), '{"v":1}');
});

test('older standby copies are not served when the primary is capped or down', async () => {
  for (const failure of [403, 503, -1]) {
    const { p, s, fo } = setup();
    await fo.put('users/a.json', '{"v":1}', 'application/json');
    copyToSecondary(p, s, 'users/a.json'); // the one-off existing-data copy
    await fo.put('users/a.json', '{"v":2}', 'application/json'); // newer primary value
    p.fail(failure);
    const own = await fo.get('users/a.json'); // the server's own latest copy, never the older standby one
    assert.equal(own.from, 'memory');
    assert.equal(await text(own.response), '{"v":2}');
    assert.equal(fo.status().activeForReads, 'secondary');
  }
});

test('a deleted primary object cannot come back from the standby', async () => {
  const { p, s, fo } = setup();
  await fo.put('users/a.json', '{"v":1}', 'application/json');
  copyToSecondary(p, s, 'users/a.json');
  await fo.del('users/a.json');
  assert.ok(!s.objects.has('users/a.json'), 'the primary delete also removes the older standby copy');
  p.fail(403);
  const gone = await fo.get('users/a.json');
  assert.equal(gone.response.status, 404, 'the deleted object is not served from the standby');
});

test('a failed standby delete is retried by resync', async () => {
  const { p, s, fo } = setup();
  await fo.put('users/a.json', '{"v":1}', 'application/json');
  copyToSecondary(p, s, 'users/a.json');
  s.fail(500);
  await fo.del('users/a.json');
  assert.equal(fo.status().waitingToDeleteFromStandby, 1);
  s.fail(0);
  await fo.resync();
  assert.equal(fo.status().waitingToDeleteFromStandby, 0);
  assert.ok(!s.objects.has('users/a.json'));
  assert.ok(!p.objects.has('users/a.json'));
});

test('signup during an outage is saved on the secondary, read back from it, then copied to the primary', async () => {
  const { p, s, fo, tick } = setup();
  p.fail(503);
  const res = await fo.put('users/new.json', '{"name":"new"}', 'application/json');
  assert.equal(res.stored, 'secondary');
  assert.equal(fo.status().waitingToCopyBackToPrimary, 1);
  assert.ok([...s.objects.keys()].some(k => k.startsWith('_viora-failover/pending/')), 'marker persisted');

  p.fail(0); tick(61_000); // primary is back and the down window has passed
  // Even though the primary answers, the newest copy is on the secondary, so it is read from there.
  assert.equal((await fo.get('users/new.json')).from, 'secondary');
  const out = await fo.resync();
  assert.equal(out.copiedToPrimary, 1);
  assert.equal(p.objects.get('users/new.json').body.toString(), '{"name":"new"}');
  assert.equal(fo.status().waitingToCopyBackToPrimary, 0);
  assert.ok(![...s.objects.keys()].some(k => k.startsWith('_viora-failover/pending/')), 'marker cleared');
  assert.equal((await fo.get('users/new.json')).from, 'primary');
});

test('an update made during an outage is not hidden by the stale primary copy', async () => {
  const { p, s, fo, tick } = setup();
  await fo.put('users/a.json', '{"v":1}', 'application/json');
  copyToSecondary(p, s, 'users/a.json');
  p.fail(503);
  await fo.put('users/a.json', '{"v":2}', 'application/json');
  p.fail(0); tick(61_000);
  assert.equal(await text((await fo.get('users/a.json')).response), '{"v":2}');
});

test('a restarted server remembers writes that still need copying back', async () => {
  const { p, fo, make, tick } = setup();
  p.fail(503);
  await fo.put('users/x.json', '{"x":1}', 'application/json');
  p.fail(0); tick(61_000);
  const fresh = make(); // same buckets, new process
  assert.equal((await fresh.get('users/x.json')).from, 'secondary');
  assert.equal((await fresh.resync()).copiedToPrimary, 1);
});

test('the fallback save log shows only saves that used the fallback', async () => {
  const { p, s, fo } = setup();
  await fo.put('users/a.json', '{"v":1}', 'application/json');
  assert.equal(fo.status().saves.recent.length, 0, 'a primary save is not a fallback save');

  p.fail(403);
  await fo.put('users/b.json', '{"v":2}', 'application/json');
  let saves = fo.status().saves;
  assert.equal(saves.provider, 'Secondary Backblaze');
  assert.equal(saves.recent[0].key, 'users/b.json');
  assert.equal(saves.recent[0].op, 'put');
  assert.equal(saves.recent[0].ok, true);
  assert.equal(saves.recent[0].where, 'fallback-only');
  assert.equal(saves.lastSave.ok, true);

  s.fail(500);
  await assert.rejects(() => fo.put('users/c.json', '{"v":3}', 'application/json'), /both failed/);
  saves = fo.status().saves;
  assert.equal(saves.recent[0].key, 'users/c.json');
  assert.equal(saves.recent[0].ok, false);
  assert.match(saves.recent[0].error, /HTTP 500/);
  assert.ok(saves.recent.length <= 20, 'the log is bounded');
});

test('the fallback log is bounded and marks a switched-off failover', async () => {
  const { p, fo } = setup();
  p.fail(403);
  for (let i = 0; i < 25; i++) await fo.put('users/' + i + '.json', '{"i":' + i + '}', 'application/json');
  assert.equal(fo.status().saves.provider, 'Secondary Backblaze');
  assert.equal(fo.status().saves.recent.length, 20, 'only the newest 20 are kept');

  const off = setup({ B2_FAILOVER_ENABLED: 'false' });
  await off.fo.put('users/off.json', '{}');
  const saves = off.fo.status().saves;
  assert.equal(saves.enabled, false);
  assert.equal(saves.reason, 'failover_switched_off');
  assert.equal(saves.recent.length, 0);
});

test('a write fails loudly when both accounts fail; nothing is reported as saved', async () => {
  const { p, s, fo } = setup();
  p.fail(503); s.fail(503);
  await assert.rejects(() => fo.put('users/a.json', '{}', 'application/json'), /both failed/);
});

test('backups and test files never use the fallback, and failover can be switched off', async () => {
  const { p, s, fo } = setup();
  await fo.put('backups/v1/data/x', 'b');
  await fo.put('_viora-storage-test/1-a.txt', 't');
  assert.equal(s.objects.size, 0);
  p.fail(503);
  await assert.rejects(() => fo.put('backups/v1/data/y', 'b'), /B2 PUT 503/);
  const off = setup({ B2_FAILOVER_ENABLED: 'false' });
  assert.equal(off.fo.isEnabled(), false);
  await off.fo.put('users/a.json', '{}');
  assert.equal(off.s.objects.size, 0);
  off.p.fail(503);
  assert.equal((await off.fo.get('users/a.json')).response.status, 503);
});

test('copying existing data only adds missing objects and never overwrites the secondary', async () => {
  const p = fakeBucket(), s = fakeBucket();
  p.objects.set('users/old.json', { body: Buffer.from('{"old":1}'), type: 'application/json' });
  p.objects.set('users/both.json', { body: Buffer.from('{"primary":1}'), type: 'application/json' });
  p.objects.set('backups/v1/data/x', { body: Buffer.from('b'), type: 'x' });
  s.objects.set('users/both.json', { body: Buffer.from('{"secondary":1}'), type: 'application/json' });
  const secondary = { missing: [], sameAsPrimary: () => false, raw: (m, ...a) => m === 'HEAD' ? s.send('GET', ...a) : s.send(m, ...a), deleteMarker: async () => {}, get: async () => null, list: async () => ({ keys: [], truncated: false }) };
  const fo = createFailover({ env: {}, primarySend: (...a) => p.send(...a), primaryList: async () => ({ keys: [...p.objects.keys()], truncated: false }), secondary, log: { error() {}, log() {} } });
  await fo.seedSecondary();
  for (let i = 0; i < 50 && fo.status().existingDataCopy.running; i++) await new Promise(r => setTimeout(r, 5));
  const report = fo.status().existingDataCopy;
  assert.equal(report.copied, 1);
  assert.equal(report.alreadyThere, 1);
  assert.equal(report.failed, 0);
  assert.equal(fo.status().saves.provider, 'Secondary Backblaze');
  const seeded = fo.status().saves.recent.find(entry => entry.where === 'seed');
  assert.ok(seeded, 'the first copy appears in the save log');
  assert.equal(seeded.key, 'users/old.json');
  assert.equal(seeded.ok, true);
  assert.equal(s.objects.get('users/old.json').body.toString(), '{"old":1}');
  assert.equal(s.objects.get('users/both.json').body.toString(), '{"secondary":1}', 'existing secondary copy untouched');
  assert.ok(!s.objects.has('backups/v1/data/x'));
});

test('a file the server already read stays readable when neither account can serve it', async () => {
  const stored = new Map([['users/a.json', '{"points":5}']]);
  let down = false;
  const f = createFailover({
    env: {}, log: { error() {}, log() {} },
    primaryList: async () => { throw new Error('cap'); },
    primarySend: async (method, key) => down ? new Response('', { status: 403 }) : new Response(stored.get(key) ?? '', { status: stored.has(key) ? 200 : 404 }),
    secondary: { missing: [], raw: async () => new Response(null, { status: 404 }), list: async () => ({ keys: [], truncated: false }), deleteMarker: async () => {} }
  });
  assert.equal(await (await f.get('users/a.json')).response.text(), '{"points":5}');
  down = true;
  const copy = await f.get('users/a.json');
  assert.equal(copy.from, 'memory');
  assert.equal(await copy.response.text(), '{"points":5}');
});

test('a file that only the primary has is never reported missing, so no blank record replaces it', async () => {
  const none = async () => new Response(null, { status: 404 });
  const make = primaryList => createFailover({
    env: {}, log: { error() {}, log() {} }, primaryList,
    primarySend: async () => new Response('', { status: 403 }),
    secondary: { missing: [], raw: none, list: async () => ({ keys: [], truncated: false }) }
  });
  await assert.rejects(() => make(async () => ({ keys: ['users/a.json'] })).get('users/a.json'), /503/);
  await assert.rejects(() => make(async () => { throw new Error('cap'); }).get('users/a.json'), /cannot tell/);
  assert.equal((await make(async () => ({ keys: [] })).get('users/new.json')).response.status, 404);
});

test('a missing bucket or dead key on the primary also switches to the secondary', async () => {
  for (const [code, status] of [['NoSuchBucket', 404], ['InvalidAccessKeyId', 400]]) {
    const { s } = setup();
    const broken = async () => new Response('<Error><Code>' + code + '</Code></Error>', { status });
    const f = createFailover({ env: {}, log: { error() {}, log() {} }, primarySend: broken, primaryList: async () => { throw new Error(code); },
      secondary: { missing: [], raw: (...a) => s.send(...a), list: async () => ({ keys: [] }) } });
    await assert.rejects(() => f.get('users/a.json'), /503/, code + ' must not look like a missing file');
    assert.equal((await f.put('users/b.json', '{}', 'application/json')).stored, 'secondary', code);
  }
});

test('copy-back does not upload while the primary still refuses reads', async () => {
  const { p, fo, tick } = setup();
  p.fail(503);
  await fo.put('users/a.json', '{"v":1}', 'application/json');
  p.fail(0); tick(61_000);
  let uploads = 0;
  const send = p.send.bind(p);
  p.send = async (method, ...rest) => { if (method === 'PUT') uploads += 1; return method === 'GET' ? new Response('', { status: 403 }) : send(method, ...rest); };
  await fo.resync();
  assert.equal(uploads, 0);
  assert.equal(fo.status().waitingToCopyBackToPrimary, 1);
});

test('an unreadable secondary never makes an older primary version the answer', async () => {
  const { p, s, fo, tick } = setup();
  await fo.put('users/a.json', 'old', 'text/plain');
  p.fail(503); await fo.put('users/a.json', 'new', 'text/plain'); p.fail(0); tick(61_000);
  s.fail(403);
  const got = await fo.get('users/a.json');
  assert.equal(await text(got.response), 'new');
});

test('a save made while copy-back is running is kept', async () => {
  const { p, fo, tick } = setup();
  p.fail(503); await fo.put('users/a.json', 'v1', 'text/plain'); p.fail(0); tick(61_000);
  const send = p.send.bind(p);
  let once = true;
  p.send = async (method, ...rest) => {
    if (method === 'PUT' && once) { once = false; p.send = send; p.fail(503); await fo.put('users/a.json', 'v2', 'text/plain'); p.fail(0); }
    return send(method, ...rest);
  };
  await fo.resync(); tick(61_000);
  assert.equal(await text((await fo.get('users/a.json')).response), 'v2');
  assert.equal(fo.status().waitingToCopyBackToPrimary, 1);
  await fo.resync();
  assert.equal(p.objects.get('users/a.json').body.toString(), 'v2');
});
