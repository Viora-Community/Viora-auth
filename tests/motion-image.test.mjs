/* Viora Motion image generation. NVIDIA is replaced by a fake fetch that answers the way the documented FLUX.1 Schnell route does. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMotionImageService, mapImageStatus } from '../motion-image.js';

const KEY = 'nvapi-secret';
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 9)]).toString('base64');
const reply = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => typeof data === 'string' ? data : JSON.stringify(data) });
const okArt = (extra = {}) => reply(200, { artifacts: [{ base64: jpg, finishReason: 'SUCCESS', seed: 7, ...extra }] });
const user = { email: 'ann@example.test' };
function make(fetchFn, env = {}, opts = {}) {
  const calls = [], errors = [];
  const fetchImpl = async (url, o) => { const rec = { url, headers: o.headers, body: JSON.parse(o.body) }; calls.push(rec); return fetchFn(rec, calls); };
  return { calls, errors, service: createMotionImageService({ env: { NVIDIA_API_KEY: KEY, MOTION_COOLDOWN_MS: '0', ...env }, fetchImpl, log: { error: (...a) => errors.push(a.join(' ')) }, ...opts }) };
}

test('generates a picture with the documented FLUX request, using the Motion key first', async () => {
  const m = make(() => okArt(), { NVIDIA_VIDEO_KEY: 'nvapi-motion' });
  const out = await m.service.generate(user, { prompt: 'A red fox in fresh snow at dawn', aspect: '16_9' });
  assert.equal(out.status, 'done'); assert.ok(out.image.dataUrl.startsWith('data:image/jpeg;base64,')); assert.deepEqual([out.options.width, out.options.height], [1344, 768]);
  const c = m.calls[0];
  assert.equal(c.url, 'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell');
  assert.equal(c.headers.Authorization, 'Bearer nvapi-motion', 'NVIDIA_VIDEO_KEY wins over NVIDIA_API_KEY');
  assert.deepEqual(c.body, { prompt: 'A red fox in fresh snow at dawn', width: 1344, height: 768, seed: 0, steps: 4, mode: 'base', cfg_scale: 0, samples: 1 });
  assert.equal(m.service.usage.get(new Date().toISOString().slice(0, 10) + '|' + user.email), 1);
});

test('falls back to NVIDIA_API_KEY, and reports not configured with no key', async () => {
  const m = make(() => okArt()); await m.service.generate(user, { prompt: 'a lighthouse' });
  assert.equal(m.calls[0].headers.Authorization, 'Bearer ' + KEY);
  const none = make(() => okArt(), { NVIDIA_API_KEY: '' });
  await assert.rejects(none.service.generate(user, { prompt: 'a lighthouse' }), e => e.code === 'not_configured');
});

test('a "bad settings" answer on a wide shape is retried once as a square', async () => {
  const m = make(rec => rec.body.width === 1024 ? okArt() : reply(422, { detail: [{ msg: 'width must be 1024' }] }));
  const out = await m.service.generate(user, { prompt: 'a lighthouse', aspect: '9_16' });
  assert.equal(m.calls.length, 2); assert.deepEqual([out.options.width, out.options.height, out.options.aspect], [1024, 1024, '1_1']);
});

test('safety refusals are not refunded; real failures are refunded once and do not use the allowance', async () => {
  const refunds = [];
  const opts = { chargeCredits: async () => ({ ok: true, charged: 1 }), refundCredits: async (u, c) => { refunds.push(c.charged); } };
  const safe = make(() => okArt({ finishReason: 'CONTENT_FILTERED' }), {}, opts);
  await assert.rejects(safe.service.generate(user, { prompt: 'something blocked' }), e => e.code === 'rejected_by_safety' && e.refund === false);
  assert.deepEqual(refunds, []);
  const bad = make(() => reply(500, 'boom ' + KEY), {}, opts);
  await assert.rejects(bad.service.generate(user, { prompt: 'a lighthouse' }), e => e.code === 'provider_error' && !e.message.includes(KEY));
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(refunds, [1]); assert.equal(bad.service.usage.get(new Date().toISOString().slice(0, 10) + '|' + user.email), 0);
});

test('status codes map to plain messages', () => {
  assert.equal(mapImageStatus(401).code, 'provider_auth'); assert.equal(mapImageStatus(404).code, 'provider_unavailable'); assert.equal(mapImageStatus(429).code, 'provider_busy');
  assert.equal(mapImageStatus(422, 'rejected by safety guardrails').code, 'rejected_by_safety'); assert.equal(mapImageStatus(422, 'bad width').code, 'invalid_request');
});

test('prompt rules, daily limit and Flash help', async () => {
  const m = make(() => okArt(), { MOTION_DAILY_LIMIT: '1' }, { flash: async () => 'A moody harbor at dusk, soft fog, cinematic light' });
  await assert.rejects(m.service.generate(user, { prompt: 'hi' }), e => e.code === 'prompt_required');
  await m.service.generate(user, { prompt: 'a lighthouse' });
  await assert.rejects(m.service.generate(user, { prompt: 'a lighthouse' }), e => e.code === 'daily_limit');
  const help = await m.service.promptHelp(user, { mode: 'improve', prompt: 'harbor' }); assert.match(help.prompt, /harbor/);
  await assert.rejects(m.service.promptHelp(user, { mode: 'nope' }), e => e.code === 'bad_request');
});
