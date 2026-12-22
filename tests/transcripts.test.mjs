import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranscriptService, youtubeId, clipTranscript } from '../transcripts.js';

const reply = (status, body) => ({ status, ok: status < 300, json: async () => body });
const make = (answers, env = {}) => {
  const calls = [];
  const service = createTranscriptService({ env: { SUPADATA_API_KEY: 'k', ...env }, pollMs: 1, fetchImpl: async (url, init) => { calls.push({ url, init }); return answers.shift(); } });
  return { service, calls };
};

test('only canonical YouTube watch links are accepted', () => {
  assert.equal(youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  for (const bad of ['https://vimeo.com/123456', 'https://evil.test/watch?v=dQw4w9WgXcQ', 'http://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=short', '']) assert.equal(youtubeId(bad), '');
});

test('captions are requested once, native only, then cached', async () => {
  const { service, calls } = make([reply(200, { content: 'hello  there' })]);
  assert.deepEqual(await service.get('dQw4w9WgXcQ', 'a'), { state: 'ready', transcript: 'hello there' });
  assert.equal((await service.get('dQw4w9WgXcQ', 'a')).state, 'ready');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /mode=native/);
  assert.equal(calls[0].init.headers['x-api-key'], 'k');
});

test('long videos are polled, missing captions say none, errors say unavailable', async () => {
  const job = make([reply(202, { jobId: 'j1' }), reply(200, { status: 'active' }), reply(200, { status: 'completed', content: 'done' })]);
  assert.equal((await job.service.get('aaaaaaaaaaa', 'a')).transcript, 'done');
  assert.equal((await make([reply(206, {})]).service.get('bbbbbbbbbbb', 'a')).state, 'none');
  assert.equal((await make([reply(500, {})]).service.get('ccccccccccc', 'a')).state, 'unavailable');
  assert.equal((await make([reply(202, { jobId: 'x' }), reply(200, { status: 'failed' })]).service.get('ddddddddddd', 'a')).state, 'unavailable');
});

test('daily limits and a missing key stop paid calls', async () => {
  const { service, calls } = make([reply(200, { content: 'one' })], { TRANSCRIPT_USER_DAILY_LIMIT: '1' });
  await service.get('aaaaaaaaaaa', 'a');
  assert.equal((await service.get('bbbbbbbbbbb', 'a')).state, 'limit');
  assert.equal(calls.length, 1);
  assert.equal((await createTranscriptService({ env: {} }).get('aaaaaaaaaaa', 'a')).state, 'unavailable');
});

test('long transcripts are cut and say so', () => {
  const out = clipTranscript('word '.repeat(10000));
  assert.ok(out.length <= 14000);
  assert.match(out, /cut off/);
});
