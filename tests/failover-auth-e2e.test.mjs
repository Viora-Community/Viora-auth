import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Fake S3 bucket server with an outage switch (e.g. 403 for a reached download cap). */
async function bucket() {
  const objects = new Map();
  const state = { down: 0, listCapped: false };
  const server = http.createServer(async (req, res) => {
    /* A download (Class B) cap leaves listing (Class C) working. */
    if (state.down && (state.listCapped || !req.url.includes('list-type=2'))) { req.resume(); res.writeHead(state.down); return res.end('<Error><Code>AccessDenied</Code><Message>Cannot download file, download cap exceeded</Message></Error>'); }
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '';
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix));
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join('') + '</ListBucketResult>');
    }
    const key = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent).join('/');
    if (req.method === 'PUT') { const c = []; for await (const x of req) c.push(x); objects.set(key, Buffer.concat(c)); res.writeHead(200); return res.end(); }
    if (req.method === 'GET' || req.method === 'HEAD') { if (!objects.has(key)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(req.method === 'GET' ? objects.get(key) : undefined); }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    res.writeHead(405); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { objects, state, server, endpoint: 'http://127.0.0.1:' + server.address().port };
}

test('new sign-ups and log-ins work during a cap, while stale standby copies are not served', { timeout: 60000 }, async t => {
  const primary = await bucket(), secondary = await bucket();
  const port = await new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: 'failover-secret', INTEL_WORKER_DISABLED: '1',
      B2_KEY_ID: 'primarykey', B2_APP_KEY: 's1', B2_BUCKET: 'viora-primary', B2_ENDPOINT: primary.endpoint, B2_REGION: 'us-east-005',
      B2_SECONDARY_KEY_ID: 'secondarykey', B2_SECONDARY_APP_KEY: 's2', B2_SECONDARY_BUCKET: 'viora-backup', B2_SECONDARY_ENDPOINT: secondary.endpoint, B2_SECONDARY_REGION: 'us-east-005' }
  });
  t.after(() => { child.kill(); primary.server.close(); secondary.server.close(); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const call = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  const pw = 'a long enough password 1';
  const userKeys = b => [...b.objects.keys()].filter(k => k.startsWith('users/'));

  // 1. Normal sign-up: saved only on the primary. The secondary is not a live mirror.
  const up = await call('/api/auth/signup', { email: 'before@example.test', password: pw, name: 'Before', terms: true });
  assert.ok(up.status < 300, JSON.stringify(up.data));
  assert.ok(userKeys(primary).length >= 1, 'user saved on primary');
  assert.deepEqual(userKeys(secondary), [], 'normal saves do not reach the secondary');

  // Simulate the one-off Admin → Storage → Copy existing data step before an outage.
  for (const [key, value] of primary.objects) secondary.objects.set(key, value);

  // 2. Primary hits its cap: the server uses its own latest copy of the account, never the standby one.
  primary.state.down = 403;
  const login = await call('/api/auth/login', { email: 'before@example.test', password: pw });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const bad = await call('/api/auth/login', { email: 'before@example.test', password: 'wrong password here' });
  assert.notEqual(bad.status, 200, 'the remembered copy still checks the password');

  // 3. A new sign-up during the outage lands on the secondary, and that user can log in.
  const during = await call('/api/auth/signup', { email: 'during@example.test', password: pw, name: 'During', terms: true });
  assert.ok(during.status < 300, JSON.stringify(during.data));
  const login2 = await call('/api/auth/login', { email: 'during@example.test', password: pw });
  assert.equal(login2.status, 200, JSON.stringify(login2.data));
  const wrong = await call('/api/auth/login', { email: 'during@example.test', password: 'wrong password here' });
  assert.notEqual(wrong.status, 200, 'wrong passwords are still rejected during failover');
  assert.ok([...secondary.objects.keys()].some(k => k.startsWith('_viora-failover/pending/')), 'remembered for copy-back');

  // 4. An existing account is never signed up again, even when listing is capped too.
  const again = await call('/api/auth/signup', { email: 'before@example.test', password: 'another long password 2', name: 'Again', terms: true });
  assert.ok(again.status >= 400, JSON.stringify(again.data));

  // 5. The primary is completely down (no reads, no listing): sign-up still works, on the secondary only.
  primary.state.listCapped = true;
  const blind = await call('/api/auth/signup', { email: 'other@example.test', password: pw, name: 'Other', terms: true });
  assert.ok(blind.status < 300, JSON.stringify(blind.data));
  const login3 = await call('/api/auth/login', { email: 'other@example.test', password: pw });
  assert.equal(login3.status, 200, JSON.stringify(login3.data));
  const twice = await call('/api/auth/signup', { email: 'other@example.test', password: 'another long password 2', name: 'Twice', terms: true });
  assert.equal(twice.status, 409, JSON.stringify(twice.data));
});
