import test from 'node:test';
import assert from 'node:assert/strict';
import { findLinks, readLinks } from '../linked-pages.js';

const user = content => ({ role: 'user', content });

test('finds links, drops trailing punctuation and ignores code', () => {
  assert.deepEqual(findLinks([user('Fix this https://a.example/robots/pocket-ai. How is it different?')]), ['https://a.example/robots/pocket-ai']);
  assert.deepEqual(findLinks([user('(see https://en.wikipedia.org/wiki/X_(y)).')]), ['https://en.wikipedia.org/wiki/X_(y)']);
  assert.deepEqual(findLinks([user('```\nfetch("https://api.example/v1")\n```')]), []);
});

test('a short follow-up keeps the earlier link, a long new message does not', () => {
  const first = user('https://a.example/p what is it?');
  assert.deepEqual(findLinks([first, { role: 'assistant', content: 'x' }, user('What kind of feedback?')]), ['https://a.example/p']);
  assert.deepEqual(findLinks([first, user('y'.repeat(500))]), []);
});

test('a read page is passed on and a failed one is reported', async () => {
  const good = await readLinks(['https://a.example/p'], async () => ({ title: 'Pocket "AI"', text: 'ESP32 board' }));
  assert.match(good.page.text, /ESP32 board/);
  assert.equal(good.page.title, 'Pocket AI');
  assert.match(good.note, /never say that you cannot open/);
  const bad = await readLinks(['https://a.example/p'], async () => { throw new Error('The page answered 403.'); });
  assert.equal(bad.page, null);
  assert.match(bad.note, /could not be opened.*403/);
});

import { slugQuery } from '../linked-pages.js';

test('an unreadable news link is searched by the headline in its address', async () => {
  const msn = 'https://www.msn.com/en-us/news/other/20-year-old-s-fate-after-beating-elderly-man-revealed/vi-AA2jTzIN?ocid=BingHp01&ei=28';
  assert.equal(slugQuery(msn), "20 year old's fate after beating elderly man revealed");
  assert.equal(slugQuery('https://site.com/2026/12/big-storm-hits-coast-1234567.html'), 'big storm hits coast');
  assert.equal(slugQuery('https://x.com/post/12345678'), null);
  assert.equal(slugQuery('not a url'), null);
  const out = await readLinks([msn], async () => ({ title: '', text: '' }));
  assert.equal(out.page, null);
  assert.equal(out.searchQuery, "20 year old's fate after beating elderly man revealed");
  assert.match(out.note, /searching the web for the headline/);
  const none = await readLinks(['https://x.com/post/12345678'], async () => { throw new Error('blocked'); });
  assert.equal(none.searchQuery, '');
  assert.match(none.note, /paste the text/);
  const read = await readLinks([msn], async () => ({ title: 'T', text: 'Body' }));
  assert.equal(read.searchQuery, '');
});
