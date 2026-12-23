/* The real server.js with a fake model and fake image providers: when pictures are searched, what the page is sent, and what is never sent. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const secret = 'images-api-test-secret', braveKey = 'test-brave-key';
const makeToken = email => { const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 120_000 })).toString('base64url'); return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url'); };
const freePort = () => new Promise((resolve, reject) => { const s = http.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sse = obj => 'data: ' + JSON.stringify(obj) + '\n\n';

function startMockProvider() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const system = String(body.messages?.[0]?.content || ''), user = String(body.messages?.at(-1)?.content || '');
    calls.push({ stream: body.stream === true, system, user });
    if (body.stream !== true) {
      const decide = system.includes('decide whether a picture would clearly help');
      const yes = decide && /Raspberry Pi/.test(user);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: decide ? (yes ? '{"images": true, "query": "Raspberry Pi 5 board"}' : '{"images": false, "query": ""}') : '{}' } }] }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse({ choices: [{ delta: { content: 'Here is ' } }] }));
    res.write(sse({ choices: [{ delta: { content: 'the answer.' } }] }));
    res.write(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    if (/slowcase/.test(user)) await new Promise(r => setTimeout(r, 100)); // the end marker arrives on its own, as from a real model
    res.end('data: [DONE]\n\n');
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, calls, close: () => server.close() })));
}

async function startServer(providerPort, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'tests/mock-image-provider.mjs')).href, 'server.js'], {
    cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), SITE_URL: 'http://127.0.0.1', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'x', TOKEN_SECRET: secret, NVIDIA_API_KEY: 'test-key', STARTERS_DISABLED: '1',
      NVIDIA_API_URL: 'http://127.0.0.1:' + providerPort, BRAVE_SEARCH_API_KEY: braveKey, ...env }
  });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) return { base, child }; } catch {} await new Promise(r => setTimeout(r, 100)); }
  child.kill(); throw new Error('server did not start');
}

async function chat(base, email, content, extra = {}) {
  const response = await fetch(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + makeToken(email) }, body: JSON.stringify({ assistant: 'flash', messages: [{ role: 'user', content }], ...extra }) });
  const text = await response.text();
  const events = [...text.matchAll(/^data: (\{.*\})$/gm)].map(m => JSON.parse(m[1]));
  const images = events.filter(e => e.viora_images).map(e => e.viora_images);
  const firstText = events.findIndex(e => e.choices?.[0]?.delta?.content), firstImages = events.findIndex(e => e.viora_images && e.viora_images.state !== 'searching');
  return { status: response.status, text, events, images, final: images.at(-1), answer: events.map(e => e.choices?.[0]?.delta?.content).filter(Boolean).join(''), done: /data: \[DONE\]/.test(text), imagesBeforeText: firstImages >= 0 && firstImages < firstText };
}
const api = async (base, route, { method = 'POST', body, email } = {}) => {
  const response = await fetch(base + route, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(email ? { Authorization: 'Bearer ' + makeToken(email) } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text(); let data = {}; try { data = JSON.parse(text); } catch {}
  return { status: response.status, data, text, headers: response.headers };
};

test('pictures in chat answers, over the real server', { timeout: 120000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port);
  t.after(() => { child.kill(); provider.close(); });
  const streamSystem = n => provider.calls.filter(c => c.stream)[n]?.system || '';

  await t.test('an ordinary question gets text only: no search, no event, no picture note', async () => {
    const n = provider.calls.length;
    const r = await chat(base, 'ann@example.test', 'What is 2 + 2?');
    assert.equal(r.status, 200); assert.equal(r.answer, 'Here is the answer.'); assert.equal(r.done, true);
    assert.equal(r.images.length, 0); assert.equal(provider.calls.length - n, 1, 'one model call, no picture decision');
    assert.doesNotMatch(provider.calls.at(-1).system, /real web pictures/);
  });

  await t.test('"Show me the Raspberry Pi 5" sends real pictures before the answer text, and the answer still streams', async () => {
    const r = await chat(base, 'ann@example.test', 'Show me the Raspberry Pi 5.');
    assert.equal(r.status, 200); assert.equal(r.done, true); assert.equal(r.answer, 'Here is the answer.');
    assert.equal(r.final.state, 'ready'); assert.equal(r.final.provider, 'brave'); assert.equal(r.final.providerLabel, 'Brave Search'); assert.equal(r.final.query, 'Raspberry Pi 5');
    assert.equal(r.final.images.length, 3); assert.equal(r.imagesBeforeText, true, 'pictures arrive ahead of the text');
    for (const image of r.final.images) {
      assert.match(image.thumb, /^https:\/\/imgs\.search\.brave\.com\//); assert.match(image.pageUrl, /^https:\/\/pictures\d\.example\.test\//);
      assert.ok(image.width > 0 && image.height > 0 && image.title && image.source);
      assert.deepEqual(Object.keys(image).sort(), ['height', 'id', 'pageUrl', 'source', 'thumb', 'title', 'width']);
    }
    assert.equal(r.text.includes(braveKey), false, 'the provider key never reaches the page');
    assert.equal(r.text.includes('original1.jpg'), false, 'original image files are never exposed');
    assert.match(streamSystem(-1) || provider.calls.filter(c => c.stream).at(-1).system, /real web pictures/);
    assert.match(provider.calls.filter(c => c.stream).at(-1).system, /do not refer to images/);
  });

  await t.test('"Explain what a Raspberry Pi is" asks the model, which says a picture helps, so pictures are shown', async () => {
    const n = provider.calls.length;
    const r = await chat(base, 'bo@example.test', 'Explain what a Raspberry Pi is.');
    assert.equal(r.final.state, 'ready'); assert.equal(r.final.query, 'Raspberry Pi 5 board'); assert.equal(r.final.images.length, 3);
    assert.equal(provider.calls.slice(n).filter(c => !c.stream && /decide whether a picture/.test(c.system)).length, 1, 'exactly one picture decision');
    assert.equal(r.answer, 'Here is the answer.');
  });

  await t.test('"What is recursion?" asks the model, which says no, so there is no event', async () => {
    const r = await chat(base, 'cy@example.test', 'What is recursion?');
    assert.equal(r.images.length, 0); assert.equal(r.answer, 'Here is the answer.'); assert.equal(r.done, true);
  });

  await t.test('a slow picture search does not hold back the words; the pictures follow them', async () => {
    const r = await chat(base, 'cy@example.test', 'Show me a slowcase rocket.');
    assert.equal(r.answer, 'Here is the answer.'); assert.equal(r.done, true);
    assert.equal(r.images[0].state, 'searching'); assert.equal(r.final.state, 'ready');
    assert.equal(r.imagesBeforeText, false);
    assert.ok(r.text.indexOf('"state":"ready"') < r.text.indexOf('[DONE]'), 'sent before the stream is marked finished');
  });

  await t.test('a failing provider is reported as unavailable with no pictures, and the answer is unaffected', async () => {
    const r = await chat(base, 'di@example.test', 'What does a failcase look like?');
    assert.equal(r.final.state, 'unavailable'); assert.deepEqual(r.final.images, []); assert.match(r.final.message, /unavailable/);
    assert.equal(r.answer, 'Here is the answer.'); assert.equal(r.done, true);
  });

  await t.test('a provider that really has nothing is reported as "none"', async () => {
    const r = await chat(base, 'ed@example.test', 'What does an emptycase look like?');
    assert.equal(r.final.state, 'none'); assert.deepEqual(r.final.images, []); assert.match(r.final.message, /No pictures/);
  });

  await t.test('when Brave fails the pictures come from Wikimedia Commons, with their licence', async () => {
    const r = await chat(base, 'flo@example.test', 'What does a bravefail look like?');
    assert.equal(r.final.state, 'ready'); assert.equal(r.final.provider, 'commons'); assert.equal(r.final.providerLabel, 'Wikimedia Commons');
    assert.ok(r.final.images.every(i => i.thumb.startsWith('https://upload.wikimedia.org/') && /CC BY 4\.0/.test(i.credit)));
  });

  await t.test('pictures can be switched off per request, and are never searched for the Humanizer or when a file is attached', async () => {
    assert.equal((await chat(base, 'gus@example.test', 'Show me the Raspberry Pi 5.', { imagesEnabled: false })).images.length, 0);
    assert.equal((await chat(base, 'gus@example.test', 'Show me the Raspberry Pi 5.', { assistant: 'humanize' })).images.length, 0);
    assert.equal((await chat(base, 'gus@example.test', 'Explain what a Raspberry Pi is.', { page: { title: 't', text: 'some attached page text' } })).images.length, 0);
  });

  await t.test('/api/images needs sign-in, POST, a query, and has its own rate limit', async () => {
    assert.equal((await api(base, '/api/images', { body: { query: 'pi' } })).status, 401);
    assert.equal((await api(base, '/api/images', { method: 'GET', email: 'hal@example.test' })).status, 405);
    assert.equal((await api(base, '/api/images', { email: 'hal@example.test', body: { query: ' ' } })).status, 400);
    const ok = await api(base, '/api/images', { email: 'hal@example.test', body: { query: 'Eiffel Tower' } });
    assert.equal(ok.status, 200); assert.equal(ok.data.state, 'ready'); assert.equal(ok.data.images.length, 3); assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.text.includes(braveKey), false);
    assert.equal((await api(base, '/api/images', { email: 'hal@example.test', body: { query: 'a failcase' } })).status, 503);
    assert.equal((await api(base, '/api/images', { email: 'hal@example.test', body: { query: 'nude photos' } })).data.state, 'none');
    let last = 200; for (let i = 0; i < 25 && last !== 429; i++) last = (await api(base, '/api/images', { email: 'ivy@example.test', body: { query: 'cat ' + i } })).status;
    assert.equal(last, 429, 'rate limited after a burst');
    assert.equal((await api(base, '/api/images', { email: 'jo@example.test', body: { query: 'cat' } })).status, 200, 'another person is not affected');
  });
});

test('with no Brave key the pictures come from Wikimedia Commons alone', { timeout: 60000 }, async t => {
  const provider = await startMockProvider();
  const { base, child } = await startServer(provider.port, { BRAVE_SEARCH_API_KEY: '' });
  t.after(() => { child.kill(); provider.close(); });
  const r = await chat(base, 'kim@example.test', 'Show me the Eiffel Tower');
  assert.equal(r.final.state, 'ready'); assert.equal(r.final.provider, 'commons'); assert.equal(r.final.images.length, 2);
});
