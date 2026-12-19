/* HTTP tests for /api/followups and /api/starters against the real server.js with a fake Backblaze bucket and a fake NVIDIA provider. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

async function fakeB2() {
  const objects = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '', keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListBucketResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join('') + '</ListBucketResult>');
    }
    if (req.method === 'GET' && url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') || '', keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListVersionsResult><IsTruncated>false</IsTruncated>' + keys.map(k => `<Version><Key>${k}</Key><VersionId>v-${k}</VersionId><IsLatest>true</IsLatest></Version>`).join('') + '</ListVersionsResult>');
    }
    const key = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent).join('/');
    if (req.method === 'PUT') { const c = []; for await (const x of req) c.push(x); objects.set(key, Buffer.concat(c)); res.writeHead(200); return res.end(); }
    if (req.method === 'GET' || req.method === 'HEAD') { if (!objects.has(key)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(req.method === 'HEAD' ? undefined : objects.get(key)); }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    res.writeHead(405); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, objects, port: server.address().port };
}

/** A fake NVIDIA chat endpoint. mode: 'ok' streams a short answer, 'fail' answers HTTP 500, 'slow' waits before answering. */

async function fakeNvidia() {
  const state = { calls: [] };
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    let body = {}; try { body = JSON.parse(raw); } catch {}
    state.calls.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '["Which five schools should I shortlist?","How do I ask for a fee waiver?","When are early deadlines due?"]' } }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, state, port: server.address().port };
}
const freePort = () => new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });

test('follow-ups and starters over HTTP', { timeout: 60000 }, async t => {
  const b2 = await fakeB2(), nv = await fakeNvidia(), port = await freePort(), base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: 'suggestions-test-secret',
      NVIDIA_API_KEY: 'nvapi-test', STARTERS_DISABLED: '1', NVIDIA_API_URL: 'http://127.0.0.1:' + nv.port, B2_KEY_ID: 'k', B2_APP_KEY: 's', B2_BUCKET: 'viora-private', B2_ENDPOINT: 'http://127.0.0.1:' + b2.port, B2_REGION: 'us-test-1',
      B2_FAILOVER_ENABLED: 'false', B2_SECONDARY_ENABLED: 'false', GROQ_API_KEY: '', BRAVE_SEARCH_API_KEY: '', TAVILY_API_KEY: '' }
  });
  t.after(() => { child.kill(); b2.server.close(); nv.server.close(); });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let data = {}; try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, headers: r.headers };
  };
  const token = (await call('/api/auth/signup', { method: 'POST', body: { email: 'sam@example.test', password: 'S3cret-pass phrase', name: 'Sam', terms: true } })).data.token;
  assert.ok(token, 'signed up');
  const messages = [{ role: 'user', content: 'Help me enter college' }, { role: 'assistant', content: 'To enter college you need to pick schools, prepare your applications and meet deadlines. Start with a list of five schools and note each deadline, essay prompt and fee waiver option.' }];

  await t.test('both routes need a signed-in person', async () => {
    assert.equal((await call('/api/followups', { method: 'POST', body: { messages } })).status, 401);
    assert.equal((await call('/api/starters')).status, 401);
  });

  await t.test('follow-ups are written by the model from this conversation', async () => {
    const r = await call('/api/followups', { method: 'POST', token, body: { messages } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.followups, ['Which five schools should I shortlist?', 'How do I ask for a fee waiver?', 'When are early deadlines due?']);
    const sent = JSON.stringify(nv.state.calls.at(-1).messages);
    assert.match(sent, /Help me enter college/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal((await call('/api/followups', { token })).status, 405);
    assert.deepEqual((await call('/api/followups', { method: 'POST', token, body: { messages: [] } })).data.followups, []);
  });

  await t.test('starters always return prompts, with evergreen ones even when the web is unreachable', async () => {
    const r = await call('/api/starters', { token });
    assert.equal(r.status, 200);
    assert.ok(r.data.prompts.length >= 2 && r.data.prompts.every(p => typeof p.text === 'string' && ['help', 'trending'].includes(p.kind)));
    assert.ok(Number.isFinite(r.data.refreshAt) && r.data.refreshAt > r.data.generatedAt);
    assert.equal((await call('/api/starters', { method: 'POST', token, body: {} })).status, 405);
  });
});
