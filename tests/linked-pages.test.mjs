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
