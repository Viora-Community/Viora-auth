/* Viora Flash speed: ordinary Flash answers ask the model not to think silently first; Think mode and other assistants do not, and a model that rejects the setting is asked again without it. */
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
  const state = { mode: 'ok', calls: 0, delayMs: 0, bodies: [], rejectNoThink: false };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    state.calls++; let parsed = {}; try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch {} state.bodies.push(parsed);
    if (state.rejectNoThink && parsed.chat_template_kwargs) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"unknown chat_template_kwargs"}'); }
    if (state.mode === 'fail') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":"boom"}'); }
    if (state.delayMs) await new Promise(r => setTimeout(r, state.delayMs));
    if (state.slowModel && parsed.model === state.slowModel) await new Promise(r => setTimeout(r, 20000));
    if (state.checkDelayMs && !parsed.stream) await new Promise(r => setTimeout(r, state.checkDelayMs));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hello from the test model. ' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'All good.' }, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, state, port: server.address().port };
}
const freePort = () => new Promise(r => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); });

async function start(extra = {}) {
  const b2 = await fakeB2(), nv = await fakeNvidia(), port = await freePort(), base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', process.env.CREDIT_TEST_DEBUG ? 'inherit' : 'ignore', 'pipe'],
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: 'credit-test-secret', ADMIN_EMAILS: 'boss@example.test',
      NVIDIA_API_KEY: 'nvapi-test', STARTERS_DISABLED: '1', NVIDIA_API_URL: 'http://127.0.0.1:' + nv.port, B2_KEY_ID: 'k', B2_APP_KEY: 's', B2_BUCKET: 'viora-private', B2_ENDPOINT: 'http://127.0.0.1:' + b2.port, B2_REGION: 'us-test-1',
      B2_FAILOVER_ENABLED: 'false', B2_SECONDARY_ENABLED: 'false', GROQ_API_KEY: '', BRAVE_SEARCH_API_KEY: '', CREDITS_DEFAULT_ALLOWANCE: '6', ...extra }
  });
  child.stderr.on('data', d => { if (process.env.CREDIT_TEST_DEBUG) process.stderr.write(d); });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let data = {}; try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text, headers: r.headers };
  };
  const signup = async (email, name = 'Test') => (await call('/api/auth/signup', { method: 'POST', body: { email, password: 'S3cret-pass phrase', name, terms: true } })).data.token;
  const login = async email => (await call('/api/auth/login', { method: 'POST', body: { email, password: 'S3cret-pass phrase' } })).data.token;
  let n = 0;
  const ask = (token, extraBody = {}) => call('/api/chat', { method: 'POST', token, body: { assistant: 'flash', messages: [{ role: 'user', content: 'distinct question number ' + (++n) + ' ' + Math.random() }], ...extraBody } });
  const balance = async token => (await call('/api/credits', { token })).data;
  return { base, b2, nv, call, signup, login, ask, balance, stop: () => { child.kill(); b2.server.close(); nv.server.close(); } };
}

test('ordinary Flash answers turn silent thinking off, other lanes do not', { timeout: 60000 }, async () => {
  const s = await start({ CREDITS_DEFAULT_ALLOWANCE: '50' });
  try {
    const user = await s.signup('walker@example.test', 'Walker');
    const last = () => s.nv.state.bodies.at(-1);
    assert.equal((await s.ask(user)).status, 200);
    assert.deepEqual(last().chat_template_kwargs, { enable_thinking: false }, 'plain Flash: fast');
    assert.equal(last().stream, true);
    assert.equal((await s.ask(user, { think: true })).status, 200);
    assert.equal(last().chat_template_kwargs, undefined, 'Think mode keeps its reasoning');
    assert.equal((await s.ask(user, { assistant: 'math' })).status, 200);
    assert.equal(last().chat_template_kwargs, undefined, 'other assistants are untouched');
    assert.equal((await s.ask(user, { assistant: 'search' })).status, 200);
    assert.deepEqual(s.nv.state.bodies.filter(b => b.stream).at(-1).chat_template_kwargs, { enable_thinking: false }, 'Pro Search starts writing at once');
    assert.equal((await s.ask(user, { assistant: 'search', responseLevel: 'max' })).status, 200);
    assert.equal(s.nv.state.bodies.filter(b => b.stream).at(-1).chat_template_kwargs, undefined, 'Max keeps its reasoning');
  } finally { s.stop(); }
});

test('when the first Math & Code model gives nothing, the backup answers without silent thinking', { timeout: 60000 }, async () => {
  const s = await start();
  try {
    s.nv.state.slowModel = 'nvidia/nemotron-3-ultra-550b-a55b';
    const user = await s.signup('math-backup@example.test');
    assert.equal((await s.ask(user, { assistant: 'math' })).status, 200);
    const last = s.nv.state.bodies.filter(b => b.stream).at(-1);
    assert.equal(last.model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.deepEqual(last.chat_template_kwargs, { enable_thinking: false });
  } finally { await s.stop(); }
});

test('a model that rejects the no-thinking setting still answers, without it', { timeout: 60000 }, async () => {
  const s = await start({ CREDITS_DEFAULT_ALLOWANCE: '50' });
  try {
    const user = await s.signup('walker@example.test', 'Walker');
    s.nv.state.rejectNoThink = true;
    const r = await s.ask(user);
    assert.equal(r.status, 200); assert.match(r.text, /All good/);
    const bodies = s.nv.state.bodies;
    assert.ok(bodies.at(-2).chat_template_kwargs && !bodies.at(-1).chat_template_kwargs, 'asked once with the setting, again without');
    const before = bodies.length;
    assert.equal((await s.ask(user)).status, 200);
    assert.equal(bodies.length - before, 1, 'the next request goes straight to the working form');
    assert.equal(bodies.at(-1).chat_template_kwargs, undefined);
  } finally { s.stop(); }
});

test('Flash does not wait long to hear whether a factual question needs the web', { timeout: 60000 }, async () => {
  const s = await start({ CREDITS_DEFAULT_ALLOWANCE: '50' });
  try {
    const user = await s.signup('walker@example.test', 'Walker');
    s.nv.state.checkDelayMs = 5000;
    const began = Date.now();
    const r = await s.ask(user, { webEnabled: true, messages: [{ role: 'user', content: 'Who wrote Fancy Bear Goes Phishing?' }] });
    assert.equal(r.status, 200); assert.match(r.text, /All good/);
    assert.ok(Date.now() - began < 4000, 'answered without sitting out the check');
    assert.doesNotMatch(r.text, /viora_sources/, 'no slow web search as a fallback');
    const check = s.nv.state.bodies.find(b => !b.stream && b.max_tokens === 140);
    assert.deepEqual(check.chat_template_kwargs, { enable_thinking: false });
  } finally { s.stop(); }
});

test('a stalled first model does not hold up "hi": the backup model answers', { timeout: 60000 }, async () => {
  const s = await start({ CREDITS_DEFAULT_ALLOWANCE: '50' });
  try {
    const user = await s.signup('quick@example.test', 'Quick');
    s.nv.state.slowModel = 'nvidia/nemotron-3.5-lightning-30b-a3b';
    const began = Date.now();
    const r = await s.ask(user, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200); assert.match(r.text, /All good/);
    assert.ok(Date.now() - began < 5500, 'did not sit out the stall');
    const asked = s.nv.state.bodies.filter(b => b.stream).map(b => b.model);
    assert.equal(asked.length, 2); assert.notEqual(asked[1], s.nv.state.slowModel);
  } finally { s.stop(); }
});
