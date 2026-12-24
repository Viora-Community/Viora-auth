/* A broken request body gets a clear 400, never "Server error". */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const freePort = () => new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });

test('unreadable request bodies are answered with 400', { timeout: 30000 }, async t => {
  const port = await freePort(), base = 'http://127.0.0.1:' + port, secret = 'bad-requests-secret';
  const child = spawn(process.execPath, ['server.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: secret, NVIDIA_API_KEY: 'test', STARTERS_DISABLED: '1' } });
  t.after(() => child.kill());
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const payload = Buffer.from(JSON.stringify({ email: 'a@example.test', exp: Date.now() + 60000 })).toString('base64url');
  const token = payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  for (const route of ['/api/chat', '/api/followups', '/api/video', '/api/images']) for (const body of ['{', 'null', '12']) {
    const r = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body });
    assert.equal(r.status, 400, route + ' ' + body);
    assert.ok((await r.json()).error);
  }
  const r = await fetch(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: '{"assistant":"flash","messages":[null]}' });
  assert.equal(r.status, 400);
});
