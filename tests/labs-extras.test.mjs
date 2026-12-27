import test from 'node:test';
import assert from 'node:assert/strict';
import { resumeInput, parseDraft, writeResume } from '../resume.js';
import { createBriefingService, BRIEFING_TTL_MS } from '../briefing.js';
import { startServer } from './passkey-harness.mjs';

const input = resumeInput({ target: 'Barista', about: 'I like people', jobs: [{ title: 'Cashier', company: 'Shop', notes: 'served 40 people a day' }] });

test('a draft cannot bring in numbers or jobs the person did not give', () => {
  const draft = parseDraft('```json\n{"summary":"Friendly worker.","jobs":[["Served 40 people daily","Raised sales by 30%"],["Invented job"]],"skills":["Service"]}\n```', input);
  assert.deepEqual(draft, { summary: 'Friendly worker.', jobs: [['Served 40 people daily']], skills: ['Service'] });
  assert.throws(() => parseDraft('no json', input), /try again/);
  assert.throws(() => resumeInput({ target: 'x' }), /first/);
});

test('a model failure is reported, not thrown raw', async () => {
  await assert.rejects(writeResume(input, async () => { throw new Error('no key'); }), { status: 502 });
});

test('headlines carry links, are cached, and an old copy survives a failed refresh', async () => {
  let calls = 0, up = true, clock = 1;
  const xml = '<rss><item><title>Big news - Reuters</title><link>https://example.com/a</link><source url="x">Reuters</source></item><item><title>Bad link</title><link>javascript:1</link></item></rss>';
  const service = createBriefingService({ now: () => clock, fetchImpl: async () => { calls++; return up ? new Response(xml) : new Response('', { status: 500 }); } });
  const first = await service.get();
  assert.deepEqual(first.sections[0].items, [{ title: 'Big news', url: 'https://example.com/a', source: 'Reuters' }]);
  const made = calls;
  await service.get();
  assert.equal(calls, made);
  up = false; clock += BRIEFING_TTL_MS + 1;
  assert.deepEqual(await service.get(), first);
});

test('both routes need a signed-in person', async () => {
  const s = await startServer({ fake: false });
  try {
    assert.equal((await fetch(s.base + '/api/briefing')).status, 401);
    assert.equal((await fetch(s.base + '/api/resume', { method: 'POST', body: '{}' })).status, 401);
  } finally { s.stop(); }
});
