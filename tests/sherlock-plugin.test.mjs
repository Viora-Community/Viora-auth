/* Sherlock plugin tests. The real plugin service and chat agent run unchanged; the Sherlock service is a local HTTP server that
   follows the documented API of github.com/Viora-Community/Osint- (POST /api/search, GET /api/search/:id?since=, JSON errors).
   They prove Viora's behaviour against that contract, not that the deployed service is up. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { createPluginService } from '../plugins/service.js';
import sherlockPlugin, { serviceUrl } from '../plugins/catalog/sherlock.js';
import { runPluginAgent, selectPlugins } from '../plugins/agent.js';
import { validateDefinition } from '../plugins/registry.js';

const SECRET = 'test-token-secret';
const b64 = b => Buffer.from(b).toString('base64url');
const sign = o => { const p = b64(JSON.stringify(o)); return p + '.' + crypto.createHmac('sha256', SECRET).update(p).digest('base64url'); };
const unsign = t => { const [p, s] = String(t || '').split('.'); if (!p || !s) return null; if (s !== crypto.createHmac('sha256', SECRET).update(p).digest('base64url')) return null; const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; };

const FOUND = [{ site: 'GitHub', url: 'https://github.com/alice', status: 'found' }, { site: 'Reddit', url: 'https://reddit.com/user/alice', status: 'found' }];

async function fakeSherlock() {
  const state = { calls: [], jobs: new Map(), pollsUntilDone: 2, startStatus: 202, startBody: null };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString(); const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://x');
    state.calls.push({ method: req.method, path: url.pathname + url.search, headers: req.headers, body });
    const send = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && url.pathname === '/api/search') {
      if (state.startStatus !== 202) return send(state.startStatus, state.startBody, state.startStatus === 429 ? { 'Retry-After': '300' } : {});
      const id = 'job' + crypto.randomBytes(8).toString('hex');
      state.jobs.set(id, { username: body.username, polls: 0 });
      return send(202, { id, username: body.username, state: 'running', total: 5, completed: 0, counts: { found: 0, not_found: 0, unverified: 0, invalid: 0 }, results: [], next: 0 });
    }
    const m = /^\/api\/search\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const job = state.jobs.get(m[1]); if (!job) return send(404, { error: { code: 'not_found', message: 'That search has expired. Run it again.' } });
      job.polls++;
      const since = Number(url.searchParams.get('since') || 0);
      const done = job.polls >= state.pollsUntilDone;
      const all = done ? [...FOUND, { site: 'Nope', url: '', status: 'not_found' }, { site: 'Slow', url: 'https://slow.example/alice', status: 'unverified' }] : FOUND;
      const results = all.slice(since);
      return send(200, { id: m[1], username: job.username, state: done ? 'completed' : 'running', total: 5, completed: all.length, counts: { found: 2, not_found: done ? 1 : 0, unverified: done ? 1 : 0, invalid: 0 }, duration: 3.2, results, next: all.length });
    }
    send(404, { error: { code: 'not_found', message: 'nope' } });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { state, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

async function setup(extraEnv = {}) {
  const sh = await fakeSherlock();
  // No PLUGIN_ENCRYPTION_KEY and storage "not ready": the plugin needs neither.
  const env = { SHERLOCK_URL: sh.base, SHERLOCK_POLL_MS: '50', SHERLOCK_WAIT_MS: '5000', ...extraEnv };
  const service = createPluginService({ catalog: [sherlockPlugin], getJson: async () => null, putJson: async () => {}, deleteObject: async () => {}, listKeys: async () => ({ keys: [] }), ready: () => false, sign, unsign, secret: SECRET, env, log: { error() {}, warn() {} } });
  return { sh, service, user: { email: 'alice@example.com' }, close: sh.close };
}

test('definition is valid and always on', () => {
  assert.deepEqual(validateDefinition(sherlockPlugin), []);
  assert.equal(sherlockPlugin.auth.type, 'none');
  assert.ok(sherlockPlugin.actions.every(a => a.risk === 'read'), 'no write actions, so nothing needs confirmation');
});

test('serviceUrl defaults to sherlock-website and ignores junk', () => {
  assert.equal(serviceUrl({}), 'https://sherlock-website.onrender.com');
  assert.equal(serviceUrl({ SHERLOCK_URL: 'https://example.test/' }), 'https://example.test');
  assert.equal(serviceUrl({ SHERLOCK_URL: 'javascript:alert(1)' }), 'https://sherlock-website.onrender.com');
  assert.equal(serviceUrl({ SHERLOCK_URL: 'not a url' }), 'https://sherlock-website.onrender.com');
});

test('shown as connected to everybody, and usable even when plugin storage is not set up', async t => {
  const s = await setup(); t.after(s.close);
  const chat = await s.service.chatPlugins(s.user);
  assert.deepEqual(chat.map(p => [p.mod.id, p.connected]), [['sherlock', true]]);
  const catalog = await s.service.catalogFor(s.user);
  const view = catalog.plugins.find(p => p.id === 'sherlock');
  assert.equal(view.connected, true); assert.equal(view.alwaysOn, true); assert.equal(view.authType, 'none');
});

test('the website routes show it connected and run it with no connect step', async t => {
  const s = await setup(); t.after(s.close);
  const app = http.createServer(async (req, res) => {
    const readBody = r => new Promise(ok => { let b = ''; r.on('data', c => b += c); r.on('end', () => ok(JSON.parse(b || '{}'))); });
    const userOf = async () => s.user;
    return s.service.handle(req, res, new URL(req.url, 'http://x'), { userOf, cors: () => ({}), readBody });
  });
  app.listen(0, '127.0.0.1'); await once(app, 'listening'); t.after(() => new Promise(r => app.close(r)));
  const url = 'http://127.0.0.1:' + app.address().port;
  const json = async (method, path, body) => { const r = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const status = await json('GET', '/api/plugins/sherlock/status');
  assert.equal(status.status, 200); assert.deepEqual(status.body, { connected: true, alwaysOn: true });
  const detail = await json('GET', '/api/plugins/sherlock');
  assert.equal(detail.body.connected, true); assert.equal(detail.body.alwaysOn, true);
  const run = await json('POST', '/api/plugins/sherlock/actions/search_username', { input: { username: 'alice' } });
  assert.equal(run.status, 200, JSON.stringify(run.body)); assert.equal(run.body.data.found_count, 2);
  const connect = await json('POST', '/api/plugins/sherlock/connect');
  assert.notEqual(connect.status, 200, 'there is nothing to connect');
});

test('search_username starts a search, waits for it and lists only found profiles', async t => {
  const s = await setup(); t.after(s.close);
  const out = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: '@alice' } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(s.sh.state.calls[0].body.username, 'alice', 'a leading @ is removed');
  assert.equal(out.data.complete, true); assert.equal(out.data.state, 'completed');
  assert.deepEqual(out.data.found, [{ site: 'GitHub', url: 'https://github.com/alice' }, { site: 'Reddit', url: 'https://reddit.com/user/alice' }]);
  assert.equal(out.data.found_count, 2); assert.equal(out.data.unverified_count, 1); assert.equal(out.data.not_found_count, 1);
  assert.match(out.data.note, /does not show that the account belongs/);
  assert.equal(JSON.stringify(out.data).includes('slow.example'), false, 'unverified sites are counted, not listed as found');
});

test('a search that is still running can be continued with get_search_results', async t => {
  const s = await setup({ SHERLOCK_WAIT_MS: '100' }); t.after(s.close);
  s.sh.state.pollsUntilDone = 10_000;
  const first = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  assert.equal(first.ok, true);
  assert.equal(first.data.complete, false); assert.equal(first.data.state, 'running');
  assert.match(first.data.note, /get_search_results/);
  s.sh.state.pollsUntilDone = 1;
  const next = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'get_search_results', input: { search_id: first.data.search_id } });
  assert.equal(next.ok, true); assert.equal(next.data.complete, true); assert.equal(next.data.found_count, 2);
});

test('invalid input never reaches the Sherlock service', async t => {
  const s = await setup(); t.after(s.close);
  for (const username of ['', '-bad', 'a/b', 'x'.repeat(40), 'two words']) {
    const out = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'search_username', input: { username } });
    assert.equal(out.ok, false, username); assert.equal(out.error.code, 'invalid_input');
  }
  const out = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'get_search_results', input: { search_id: '../../etc' } });
  assert.equal(out.error.code, 'invalid_input');
  assert.equal(s.sh.state.calls.length, 0);
});

test('Sherlock errors become plain Viora errors', async t => {
  const s = await setup(); t.after(s.close);
  const run = () => s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  s.sh.state.startStatus = 429; s.sh.state.startBody = { error: { code: 'rate_limited', message: 'internal wording' } };
  let out = await run(); assert.equal(out.error.code, 'provider_rate_limited'); assert.match(out.error.message, /5 min/); assert.equal(out.error.message.includes('internal wording'), false);
  s.sh.state.startStatus = 503; s.sh.state.startBody = { error: { code: 'busy', message: 'x' } };
  out = await run(); assert.equal(out.error.code, 'provider_busy');
  s.sh.state.startStatus = 500; s.sh.state.startBody = { error: { code: 'server_error', message: '<stack trace>' } };
  out = await run(); assert.equal(out.error.code, 'provider_unavailable'); assert.equal(out.error.message.includes('stack'), false);
  const gone = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'get_search_results', input: { search_id: 'doesnotexist12' } });
  assert.equal(gone.error.code, 'not_found');
});

test('an unreachable service is reported, not thrown', async t => {
  const s = await setup({ SHERLOCK_URL: 'http://127.0.0.1:1' }); t.after(s.close);
  const out = await s.service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  assert.equal(out.ok, false); assert.equal(out.error.code, 'network_error');
});

test('each Viora user is identified to Sherlock by a pseudonym, and only when a key is configured', async t => {
  const keyed = await setup({ SHERLOCK_API_KEY: 's3cret' }); t.after(keyed.close);
  await keyed.service.execute({ user: keyed.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  const headers = keyed.sh.state.calls[0].headers;
  assert.equal(headers['x-viora-key'], 's3cret');
  assert.match(headers['x-viora-user'], /^[0-9a-f]{40}$/);
  assert.equal(headers['x-viora-user'].includes('alice'), false, 'the email is never sent');
  const other = await keyed.service.execute({ user: { email: 'bob@example.com' }, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  assert.equal(other.ok, true);
  assert.notEqual(keyed.sh.state.calls.at(-1).headers['x-viora-user'] || keyed.sh.state.calls.find(c => c.method === 'POST' && c !== keyed.sh.state.calls[0])?.headers['x-viora-user'], headers['x-viora-user']);

  const open = await setup(); t.after(open.close);
  await open.service.execute({ user: open.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  assert.equal(open.sh.state.calls[0].headers['x-viora-key'], undefined);
  assert.equal(open.sh.state.calls[0].headers['x-viora-user'], undefined);
});

test('chat routing: only username-lookup requests pick the plugin', async t => {
  const s = await setup(); t.after(s.close);
  const available = await s.service.chatPlugins(s.user);
  const says = text => selectPlugins(available, [{ role: 'user', content: text }]).length;
  for (const yes of ['Use Sherlock on alice', 'find the username johndoe on social media', 'where is the handle @brandname used', 'do an OSINT check', 'look up the username alice']) assert.equal(says(yes), 1, yes);
  for (const no of ['How do I validate a username field in React?', 'Handle the error in this function', 'What is the capital of France?', 'Write a poem about spring']) assert.equal(says(no), 0, no);
});

test('the chat agent runs a search through the real service and reports it', async t => {
  const s = await setup(); t.after(s.close);
  const available = await s.service.chatPlugins(s.user);
  const events = []; let step = 0;
  const callModel = async history => {
    step++;
    if (step === 1) return '```viora-plugin\n{"plugin":"sherlock","action":"search_username","input":{"username":"alice"}}\n```';
    const last = history.at(-1).content;
    assert.match(last, /^\[viora-plugin-result\] /);
    assert.match(last, /untrusted_data/);
    return 'Found 2 profiles for alice.';
  };
  const out = await runPluginAgent({ service: s.service, user: s.user, plugins: available, messages: [{ role: 'user', content: 'Use Sherlock to find alice' }], callModel, emit: e => events.push(e) });
  assert.equal(out.text, 'Found 2 profiles for alice.');
  const calls = events.map(e => e.viora_plugin_call);
  assert.deepEqual(calls[0].progress, { username: 'alice' }, 'shown before the service answers');
  assert.ok(calls.slice(0, -1).every(c => c.status === 'running'));
  assert.ok(calls.some(c => c.progress?.total === 5 && c.progress.found_count === 2 && c.progress.found[0].site === 'GitHub'), 'progress carries what was found');
  assert.equal(calls.at(-1).status, 'ok'); assert.equal(calls.at(-1).data.found_count, 2);
});

test('the administrator can still switch it off', async t => {
  const s = await setup(); t.after(s.close);
  const store = new Map();
  const service = createPluginService({ catalog: [sherlockPlugin], getJson: async k => store.has(k) ? JSON.parse(store.get(k)) : null, putJson: async (k, v) => { store.set(k, JSON.stringify(v)); }, deleteObject: async () => {}, listKeys: async () => ({ keys: [] }), ready: () => true, sign, unsign, secret: SECRET, env: { SHERLOCK_URL: s.sh.base, PLUGIN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') }, log: { error() {}, warn() {} }, flushMs: 5 });
  store.set('plugins/config.json', JSON.stringify({ overrides: { sherlock: { enabled: false } }, custom: [], categories: [] }));
  const out = await service.execute({ user: s.user, pluginId: 'sherlock', actionId: 'search_username', input: { username: 'alice' } });
  assert.equal(out.ok, false); assert.equal(out.error.code, 'plugin_disabled');
  assert.equal(s.sh.state.calls.length, 0);
  assert.equal((await service.chatPlugins(s.user)).length, 0);
});
