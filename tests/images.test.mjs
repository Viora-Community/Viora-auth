import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageService, planImages, decideImages, imageEvent, fromBrave, fromCommons, safeHttps, cleanQuery, IMAGE_NOTE } from '../images.js';

const ask = text => planImages([{ role: 'user', content: text }]);

test('explicit requests to see something search straight away, with a clean query', () => {
  for (const [text, query] of [
    ['Show me the Raspberry Pi 5.', 'Raspberry Pi 5'],
    ['What does the Eiffel Tower look like?', 'Eiffel Tower'],
    ['Show me different types of Arduino boards.', 'different types of Arduino boards'],
    ['What does a DS1307 RTC module look like?', 'DS1307 RTC module'],
    ['Can you show me pictures of red pandas?', 'red pandas'],
    ['Find me an image of a golden retriever puppy please', 'golden retriever puppy'],
  ]) assert.deepEqual((({ decision, query }) => ({ decision, query }))(ask(text)), { decision: 'yes', query }, text);
});

test('short "what is it" questions are left to a model, and tasks, code, maths and refusals never search', () => {
  assert.equal(ask('Explain what a Raspberry Pi is.').decision, 'maybe');
  assert.equal(ask('Explain what a Raspberry Pi is.').query, 'Raspberry Pi');
  assert.equal(ask('types of resistors').decision, 'maybe');
  for (const text of ['What is 2 + 2?', '2+2', 'Write a poem about the Eiffel Tower', 'show me the code', 'Show me how to wire a DS1307', 'Show me the difference between TCP and UDP', 'Show me a list of arduino boards',
    'Fix this: ```js\nconst a = 1;\n```', 'hi', 'no pictures please, what is a Raspberry Pi', 'show me nude photos', 'What does my neighbor look like', 'Summarize what a Raspberry Pi is', 'x'.repeat(400)])
    assert.equal(ask(text).decision, 'no', text);
  assert.equal(planImages([{ role: 'user', content: 'Show me a Raspberry Pi' }], { assistant: 'humanize' }).decision, 'no');
  assert.equal(planImages([{ role: 'user', content: 'Show me a Raspberry Pi' }], { assistant: 'math' }).decision, 'no');
  assert.equal(planImages([{ role: 'user', content: 'What is a Raspberry Pi?' }], { hasAttachment: true }).decision, 'no');
  assert.equal(planImages([], {}).decision, 'no');
  assert.equal(planImages([{ role: 'assistant', content: 'Show me a Raspberry Pi' }]).decision, 'no', 'only the person\'s own message counts');
});

test('the model decides the "maybe" cases, and failure or nonsense means no pictures', async () => {
  const plan = ask('Explain what a Raspberry Pi is.');
  const msgs = [{ role: 'user', content: 'Explain what a Raspberry Pi is.' }];
  assert.deepEqual(await decideImages(async () => '{"images": true, "query": "Raspberry Pi 5 board"}', msgs, plan), { show: true, query: 'Raspberry Pi 5 board' });
  assert.deepEqual(await decideImages(async () => '<think>hmm</think>```json\n{"images": true}\n```', msgs, plan), { show: true, query: 'Raspberry Pi' }, 'falls back to the heuristic query');
  assert.deepEqual(await decideImages(async () => '{"images": false, "query": ""}', msgs, plan), { show: false, query: '' });
  assert.deepEqual(await decideImages(async () => 'yes please', msgs, plan), { show: false, query: '' });
  assert.deepEqual(await decideImages(async () => { throw new Error('model down'); }, msgs, plan), { show: false, query: '' });
  assert.deepEqual(await decideImages(async () => '{"images": true, "query": "nude beach"}', msgs, plan), { show: false, query: '' });
});

const braveResult = (n, extra = {}) => ({ title: 'Raspberry Pi 5 ' + n, url: `https://shop${n}.example.com/pi5`, source: `shop${n}.example.com`, thumbnail: { src: `https://imgs.search.brave.com/abc${n}/rs:fit:500:0:0/g:ce/img${n}`, width: 500, height: 333 }, properties: { url: `https://shop${n}.example.com/full${n}.jpg`, width: 2000, height: 1333 }, confidence: 'high', ...extra });
const commonsPage = (n, extra = {}) => ({ index: n, title: `File:Pi_${n}.jpg`, imageinfo: [{ mime: 'image/jpeg', thumburl: `https://upload.wikimedia.org/wikipedia/commons/thumb/a/a${n}/Pi_${n}.jpg/800px-Pi_${n}.jpg`, thumbwidth: 800, thumbheight: 600, url: `https://upload.wikimedia.org/wikipedia/commons/a/a${n}/Pi_${n}.jpg`, descriptionurl: `https://commons.wikimedia.org/wiki/File:Pi_${n}.jpg`, extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' }, Artist: { value: '<a href="//x">Jane Doe</a>' }, ObjectName: { value: 'Raspberry Pi ' + n } } }], ...extra });
const json = body => ({ ok: true, status: 200, json: async () => body });
const status = code => ({ ok: false, status: code, json: async () => ({}) });

function rig({ brave, commons, env = { BRAVE_SEARCH_API_KEY: 'brave-secret-key' } } = {}) {
  const calls = []; let clock = Date.UTC(2026, 11, 20, 12);
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url); calls.push({ host: u.hostname, params: u.searchParams, headers: init.headers || {} });
    if (u.hostname === 'api.search.brave.com') { const r = await brave(calls.filter(c => c.host === u.hostname).length); if (r instanceof Error) throw r; return r; }
    if (u.hostname === 'commons.wikimedia.org') { const r = await commons(calls.filter(c => c.host === u.hostname).length); if (r instanceof Error) throw r; return r; }
    throw new Error('unexpected host ' + u.hostname);
  };
  const service = createImageService({ fetchImpl, env, now: () => clock, log: () => {} });
  return { service, calls, tick: ms => { clock += ms; }, hosts: () => calls.map(c => c.host) };
}

test('Brave results become safe pictures, and the key goes only in a request header', async () => {
  const r = rig({ brave: async () => json({ results: [1, 2, 3, 4, 5, 6, 7, 8].map(n => braveResult(n)) }), commons: async () => json({}) });
  const out = await r.service.search('Raspberry Pi 5');
  assert.equal(out.state, 'ready'); assert.equal(out.provider, 'brave'); assert.equal(out.images.length, 6);
  assert.deepEqual(out.images[0], { id: 'i1', title: 'Raspberry Pi 5 1', thumb: 'https://imgs.search.brave.com/abc1/rs:fit:500:0:0/g:ce/img1', pageUrl: 'https://shop1.example.com/pi5', source: 'shop1.example.com', width: 500, height: 333 });
  const call = r.calls[0];
  assert.equal(call.headers['X-Subscription-Token'], 'brave-secret-key');
  assert.equal(call.params.get('q'), 'Raspberry Pi 5'); assert.equal(call.params.get('safesearch'), 'strict');
  assert.equal(JSON.stringify(out).includes('brave-secret-key'), false, 'the key is never in a result');
  assert.equal(JSON.stringify(imageEvent(out)).includes('brave-secret-key'), false);
  assert.ok(out.images.every(i => !('properties' in i) && !i.thumb.includes('example.com/full')), 'originals are never exposed, only the proxied thumbnail');
});

test('results from unexpected hosts, plain http, or without a thumbnail are dropped', () => {
  assert.equal(fromBrave(braveResult(1, { thumbnail: { src: 'https://evil.example.com/x.jpg', width: 1, height: 1 } })), null);
  assert.equal(fromBrave(braveResult(1, { thumbnail: { src: 'http://imgs.search.brave.com/x', width: 1, height: 1 } })), null);
  assert.equal(fromBrave(braveResult(1, { thumbnail: { src: 'https://imgs.search.brave.com.evil.example/x', width: 1, height: 1 } })), null);
  assert.equal(fromBrave(braveResult(1, { thumbnail: undefined })), null);
  assert.equal(fromBrave(braveResult(1, { url: 'javascript:alert(1)' })), null);
  assert.equal(fromBrave(braveResult(1, { url: 'https://user:pw@example.com/' })), null);
  const odd = fromBrave(braveResult(1, { thumbnail: { src: 'https://imgs.search.brave.com/a', width: 'wide', height: -4 }, properties: {}, title: '<script>alert(1)</script>\n' + 'x'.repeat(300) }));
  assert.deepEqual([odd.width, odd.height], [0, 0], 'unknown sizes stay unknown so the page can reserve a default shape');
  assert.ok(odd.title.length <= 140 && !/[<>\n]/.test(odd.title));
  assert.equal(safeHttps('https://upload.wikimedia.org/a', { hostOk: h => h === 'upload.wikimedia.org' }), 'https://upload.wikimedia.org/a');
  assert.equal(safeHttps('https://x.test/a', { hostOk: () => false }), '');
});

test('Commons pictures carry their licence and artist, and unlicensed or odd files are skipped', () => {
  const ok = fromCommons(commonsPage(1));
  assert.equal(ok.credit, 'Jane Doe · CC BY-SA 4.0'); assert.equal(ok.source, 'commons.wikimedia.org'); assert.equal(ok.title, 'Raspberry Pi 1');
  assert.equal(fromCommons(commonsPage(1, { imageinfo: [{ ...commonsPage(1).imageinfo[0], extmetadata: {} }] })), null, 'no licence, no picture');
  assert.equal(fromCommons(commonsPage(1, { imageinfo: [{ ...commonsPage(1).imageinfo[0], mime: 'video/webm' }] })), null);
  assert.equal(fromCommons(commonsPage(1, { imageinfo: [{ ...commonsPage(1).imageinfo[0], thumburl: 'https://evil.example/x.jpg', url: 'https://evil.example/x.jpg' }] })), null);
  assert.equal(fromCommons({ title: 'File:x.jpg' }), null);
});

test('with no Brave key only Commons is asked, and its answer is used', async () => {
  const r = rig({ env: {}, brave: async () => { throw new Error('must not be called'); }, commons: async () => json({ query: { pages: [3, 1, 2].map(n => commonsPage(n)) } }) });
  const out = await r.service.search('Eiffel Tower');
  assert.deepEqual(r.hosts(), ['commons.wikimedia.org']); assert.equal(out.provider, 'commons'); assert.equal(out.images.length, 3);
  assert.deepEqual(out.images.map(i => i.title), ['Raspberry Pi 1', 'Raspberry Pi 2', 'Raspberry Pi 3'], 'kept in the provider\'s order');
  assert.match(r.calls[0].headers['User-Agent'], /Viora/);
});

test('a failing Brave falls back to Commons, and both failing is reported as unavailable, never as empty', async () => {
  let r = rig({ brave: async () => status(500), commons: async () => json({ query: { pages: [commonsPage(1)] } }) });
  let out = await r.service.search('pi'); assert.equal(out.state, 'ready'); assert.equal(out.provider, 'commons'); assert.deepEqual(r.hosts(), ['api.search.brave.com', 'commons.wikimedia.org']);
  r = rig({ brave: async () => new TypeError('network'), commons: async () => status(503) });
  out = await r.service.search('pi'); assert.equal(out.state, 'unavailable'); assert.deepEqual(out.images, []);
  assert.deepEqual(imageEvent(out).images, []); assert.match(imageEvent(out).message, /unavailable/);
  r = rig({ brave: async () => status(429), commons: async () => json({ query: { pages: [] } }) });
  out = await r.service.search('pi'); assert.equal(out.state, 'unavailable', 'Brave failed and Commons found nothing: the search was incomplete, not empty');
});

test('"no pictures" is reported only when the providers really answered with nothing', async () => {
  const r = rig({ brave: async () => json({ results: [] }), commons: async () => json({ batchcomplete: true }) });
  const out = await r.service.search('zzzz qqqq xxxx');
  assert.equal(out.state, 'none'); assert.deepEqual(out.images, []); assert.match(imageEvent(out).message, /No pictures/);
});

test('searches are cached briefly, in memory only, and failures are never cached', async () => {
  let n = 0;
  const r = rig({ brave: async () => (++n === 1 ? status(500) : json({ results: [braveResult(1), braveResult(2), braveResult(3)] })), commons: async () => json({}) });
  assert.equal((await r.service.search('Raspberry Pi 5')).state, 'unavailable');
  const first = await r.service.search('Raspberry Pi 5');
  assert.equal(first.state, 'ready', 'the failure was not cached'); assert.equal(n, 2);
  const again = await r.service.search('  raspberry   PI 5!! ');
  assert.equal(again.cached, true); assert.equal(n, 2, 'same question, no second call');
  r.tick(9 * 60 * 1000); assert.equal((await r.service.search('raspberry pi 5')).cached, true);
  r.tick(2 * 60 * 1000); assert.notEqual((await r.service.search('raspberry pi 5')).cached, true); assert.equal(n, 3, 'expired after ten minutes');
  const long = createImageService({ fetchImpl: async () => json({ results: [braveResult(1)] }), env: { BRAVE_SEARCH_API_KEY: 'k', IMAGE_CACHE_TTL_MS: '999999999' }, log: () => {} });
  assert.equal(long.stats().cacheTtlMs, 30 * 60 * 1000, 'the cache can never be made long-lived');
});

test('two people asking at once share one provider call', async () => {
  let n = 0; let release; const gate = new Promise(res => { release = res; });
  const r = rig({ brave: async () => { n++; await gate; return json({ results: [braveResult(1)] }); }, commons: async () => json({}) });
  const a = r.service.search('Arduino Uno'), b = r.service.search('arduino uno');
  release(); const [x, y] = await Promise.all([a, b]);
  assert.equal(n, 1); assert.equal(x.images.length, 1); assert.equal(y.images.length, 1);
});

test('the daily Brave budget is respected and the day rolls over', async () => {
  const r = rig({ env: { BRAVE_SEARCH_API_KEY: 'k', IMAGE_SEARCH_DAILY_LIMIT: '2' }, brave: async () => json({ results: [braveResult(1), braveResult(2), braveResult(3)] }), commons: async () => json({ query: { pages: [commonsPage(1)] } }) });
  await r.service.search('one'); await r.service.search('two');
  const third = await r.service.search('three');
  assert.equal(third.provider, 'commons', 'over budget: Commons only'); assert.equal(r.calls.filter(c => c.host === 'api.search.brave.com').length, 2);
  r.tick(24 * 60 * 60 * 1000);
  assert.equal((await r.service.search('four')).provider, 'brave', 'a new day, a new budget');
});

test('repeated provider errors pause Brave for a minute instead of hammering it', async () => {
  const r = rig({ brave: async () => status(500), commons: async () => json({ query: { pages: [commonsPage(1)] } }) });
  for (const q of ['a1', 'b2', 'c3']) await r.service.search(q);
  const before = r.calls.filter(c => c.host === 'api.search.brave.com').length;
  await r.service.search('d4'); assert.equal(r.calls.filter(c => c.host === 'api.search.brave.com').length, before, 'paused');
  r.tick(61 * 1000); await r.service.search('e5'); assert.equal(r.calls.filter(c => c.host === 'api.search.brave.com').length, before + 1, 'tries again after a minute');
});

test('sensitive, empty and absurd queries never reach a provider', async () => {
  const r = rig({ brave: async () => json({ results: [braveResult(1)] }), commons: async () => json({}) });
  for (const q of ['nude models', '', ' ', 'a']) { const out = await r.service.search(q); assert.notEqual(out.state, 'ready', q); }
  assert.equal(r.calls.length, 0, 'none of them reached a provider');
  assert.equal(/[<>]/.test(cleanQuery('<script>alert(1)</script>')), false);
  assert.equal(cleanQuery('see https://evil.example/x?y=1 the Eiffel   Tower\n'), 'see the Eiffel Tower');
  assert.ok(cleanQuery('x'.repeat(500)).length <= 100);
});

test('a cancelled request stops the search and is not cached', async () => {
  const controller = new AbortController();
  const r = rig({ brave: async () => { controller.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }, commons: async () => json({}) });
  await assert.rejects(r.service.search('Arduino', { signal: controller.signal }));
  assert.equal(r.service.stats().cacheEntries, 0);
});

test('the event sent to the page holds only what the page needs', () => {
  const out = imageEvent({ state: 'ready', provider: 'brave', query: 'pi', images: [{ id: 'i1', title: 't', thumb: 'https://imgs.search.brave.com/x', pageUrl: 'https://a.example/', source: 'a.example', width: 5, height: 4, secret: 'no', properties: { url: 'https://orig.example/x.jpg' } }] });
  assert.deepEqual(Object.keys(out.images[0]).sort(), ['height', 'id', 'pageUrl', 'source', 'thumb', 'title', 'width']);
  assert.equal(out.providerLabel, 'Brave Search');
  assert.match(IMAGE_NOTE, /do not refer to images/);
});
