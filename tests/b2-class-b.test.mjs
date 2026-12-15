import test from 'node:test';
import assert from 'node:assert/strict';
import { createFailover, createClassBMeter } from '../b2.js';

function fakeBucket(onRead = () => {}) {
  const objects = new Map(), calls = [];
  let failWith = 0;
  const send = async (method, key, body, _q, type) => {
    calls.push(method + ' ' + key);
    if (method === 'GET') onRead();
    if (failWith) return new Response('<Error/>', { status: failWith });
    if (method === 'PUT') { objects.set(key, { body: Buffer.from(body), type }); return new Response('', { status: 200 }); }
    if (method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    const o = objects.get(key);
    return o ? new Response(o.body, { status: 200, headers: { 'content-type': o.type } }) : new Response(null, { status: 404 });
  };
  return { objects, calls, send, fail: s => { failWith = s; } };
}

function setup({ cap = '10' } = {}) {
  let clock = Date.parse('2026-12-15T10:00:00Z');
  const now = () => clock;
  const meter = createClassBMeter({ env: { B2_CLASS_B_DAILY_CAP: cap }, now });
  const p = fakeBucket(() => meter.count()), s = fakeBucket();
  const secondary = {
    missing: [], sameAsPrimary: () => false, raw: s.send,
    deleteMarker: async key => { s.objects.delete(key); },
    get: async key => { const o = s.objects.get(key); return o ? { body: o.body } : null; },
    list: async () => ({ keys: [], truncated: false, nextToken: '' })
  };
  const make = m => createFailover({ env: {}, primarySend: p.send, secondary, log: { error() {}, log() {} }, now, meter: m });
  const fill = () => { for (let i = 0; i < 9; i++) meter.count(); };
  return { p, s, meter, fo: make(meter), make, fill, now, tick: ms => { clock += ms; } };
}
const text = async result => result.response.text();
const primaryReads = p => p.calls.filter(c => c.startsWith('GET')).length;

test('below 90% nothing is backed up', async () => {
  const { s, fo } = setup();
  await fo.put('users/a.json', '1', 'application/json');
  await fo.get('users/a.json');
  assert.equal(s.objects.size, 0);
});

test('near the cap a save is backed up and read from the secondary', async () => {
  const { p, s, fo, fill } = setup();
  fill();
  await fo.put('users/a.json', '1', 'application/json');
  assert.ok(p.objects.has('users/a.json') && s.objects.has('users/a.json'));
  const before = primaryReads(p);
  assert.equal(await text(await fo.get('users/a.json')), '1');
  assert.equal(primaryReads(p), before);
});

test('near the cap a file is read from the primary once, then spared', async () => {
  const { p, s, fo, fill, tick } = setup();
  p.objects.set('users/old.json', { body: Buffer.from('old'), type: 'application/json' });
  fill();
  assert.equal(await text(await fo.get('users/old.json')), 'old');
  assert.equal(s.objects.get('users/old.json').body.toString(), 'old');
  tick(60 * 60e3);
  assert.equal(await text(await fo.get('users/old.json')), 'old');
  assert.equal(primaryReads(p), 1);
});

test('a backed-up file stays readable once the primary refuses', async () => {
  const { p, fo, fill } = setup();
  fill();
  await fo.put('users/a.json', '1', 'application/json');
  p.fail(403);
  await fo.put('users/b.json', '2', 'application/json');
  assert.equal(await text(await fo.get('users/a.json')), '1');
});

test('a delete removes the backup, and a failed backup does not fail the save', async () => {
  const { s, fo, fill } = setup();
  fill();
  await fo.put('users/a.json', '1', 'application/json');
  await fo.del('users/a.json');
  assert.ok(!s.objects.has('users/a.json'));
  s.fail(500);
  assert.equal((await fo.put('users/a.json', '2', 'application/json')).stored, 'primary');
  assert.equal(fo.status().classB.backedUpFiles, 0);
});

test('the count resets at midnight GMT and survives a restart', async () => {
  const { s, meter, make, now, tick } = setup({ cap: '1000' });
  const running = make(meter);
  await running.get('users/x.json');
  for (let i = 0; i < 100; i++) meter.count();
  await running.get('users/x.json'); // stores the count on the secondary
  assert.ok(s.objects.has('_viora-failover/class-b.json'));
  const restarted = createClassBMeter({ env: { B2_CLASS_B_DAILY_CAP: '1000' }, now });
  await make(restarted).get('users/x.json');
  assert.ok(restarted.state().used >= 100);
  tick(24 * 3600e3);
  assert.equal(restarted.state().used, 0);
});

test('a cap of 0 turns the early switch off', () => {
  const meter = createClassBMeter({ env: { B2_CLASS_B_DAILY_CAP: '0' } });
  meter.count();
  assert.equal(meter.over(), false);
});
