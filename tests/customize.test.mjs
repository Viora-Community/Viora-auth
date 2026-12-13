/* Themes & rewards shop: server-side prices, one-time charges, ownership, reset and refunds. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRewardsService, rewardKey } from '../rewards.js';
import { createCustomizeService, customizeKey, CATALOG, CustomizeError, RETIRED_PRICES } from '../customize.js';

const E = 'shopper@example.test';

function setup(points = 0) {
  const store = new Map();
  const now = () => Date.parse('2026-12-11T10:00:00Z');
  const rewards = createRewardsService({
    getJson: async key => (store.has(key) ? JSON.parse(store.get(key)) : null),
    putJson: async (key, value) => { store.set(key, JSON.stringify(value)); },
    grantMembership: async () => ({ until: null }), now
  });
  const svc = createCustomizeService({ getJson: async key => (store.has(key) ? JSON.parse(store.get(key)) : null), putJson: async (key, value) => { store.set(key, JSON.stringify(value)); }, rewards, now });
  if (points) store.set(rewardKey(E), JSON.stringify({ version: 1, email: E, points }));
  return { svc, store, points: () => JSON.parse(store.get(rewardKey(E))).points, owned: kind => JSON.parse(store.get(customizeKey(E))).owned[kind] };
}

const none = { theme: null, bubble: null, wallpaper: null, font: null };

test('every catalog item is unique and priced, and no characters are sold', () => {
  assert.deepEqual(Object.keys(CATALOG), ['themes', 'bubbles', 'wallpapers', 'fonts']);
  const all = Object.values(CATALOG).flat();
  assert.equal(new Set(all.map(item => item.id)).size, all.length, 'item ids are unique');
  for (const item of all) {
    assert.ok(item.name && item.rarity && item.description, item.id + ' has display copy');
    assert.ok(['Common', 'Rare', 'Epic', 'Legendary'].includes(item.rarity), item.id + ' has a real rarity');
    assert.ok(Number.isInteger(item.price) && item.price > 0, item.id + ' has a whole price');
    assert.equal(Object.hasOwn(RETIRED_PRICES, item.id), false, item.id + ' does not reuse a retired id');
  }
});

test('a new account has the original look and reading it writes nothing', async () => {
  const c = setup(75);
  const v = await c.svc.status(E);
  assert.equal(v.points, 75);
  assert.deepEqual(v.owned, { themes: [], bubbles: [], wallpapers: [], fonts: [] });
  assert.deepEqual(v.equipped, none);
  assert.equal(c.store.size, 1);
});

test('a purchase deducts once, and a repeat or parallel buy is refused', async () => {
  const c = setup(300);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => c.svc.buy(E, 'cyberpunk')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'already_owned').length, 7);
  assert.equal(c.points(), 200);
  assert.deepEqual(c.owned('themes'), ['cyberpunk']);
});

test('too few points or an unknown item changes nothing', async () => {
  const c = setup(30);
  await assert.rejects(() => c.svc.buy(E, 'bubble-neon'), error => error.status === 402);
  await assert.rejects(() => c.svc.buy(E, 'nova'), error => error.status === 404);
  assert.equal(c.points(), 30);
  assert.equal(c.store.has(customizeKey(E)), false);
});

test('owned items apply, and reset restores the original look without losing them', async () => {
  const c = setup(500);
  await assert.rejects(() => c.svc.equip(E, { kind: 'theme', itemId: 'cyberpunk' }), error => error.status === 403);
  await assert.rejects(() => c.svc.equip(E, { kind: 'character', itemId: 'nova' }), error => error.status === 400);
  for (const id of ['cyberpunk', 'bubble-solid', 'wall-dots', 'font-serif']) await c.svc.buy(E, id);
  await c.svc.equip(E, { kind: 'theme', itemId: 'cyberpunk' });
  await c.svc.equip(E, { kind: 'bubble', itemId: 'bubble-solid' });
  await c.svc.equip(E, { kind: 'wallpaper', itemId: 'wall-dots' });
  let v = await c.svc.equip(E, { kind: 'font', itemId: 'font-serif' });
  assert.deepEqual(v.equipped, { theme: 'cyberpunk', bubble: 'bubble-solid', wallpaper: 'wall-dots', font: 'font-serif' });
  await assert.rejects(() => c.svc.equip(E, { kind: 'bubble', itemId: 'cyberpunk' }), error => error.status === 404);
  v = await c.svc.equip(E, { kind: 'reset' });
  assert.deepEqual(v.equipped, none);
  assert.deepEqual(v.owned.themes, ['cyberpunk']);
  assert.deepEqual((await c.svc.status(E)).equipped, none, 'the reset is saved');
});

test('retired characters and accessories are refunded exactly once', async () => {
  const c = setup(10);
  c.store.set(customizeKey(E), JSON.stringify({
    owned: { characters: ['nova', 'pulse', 'ghost'], accessories: ['cap'], themes: ['sunset'] },
    equipped: { character: 'pulse', theme: 'sunset', accessories: { hat: 'cap' } }
  }));
  const [first] = await Promise.all([c.svc.status(E), c.svc.status(E)]);
  assert.equal(first.points, 160);
  assert.equal(first.refund.points, 150);
  assert.equal((await c.svc.status(E)).points, 160);
  assert.equal(c.points(), 160);
  assert.deepEqual(first.owned.themes, ['sunset']);
  assert.equal(first.equipped.theme, 'sunset', 'the applied theme stays');
});

test('the API only accepts an item id, never a price or a balance', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /\/api\/customize\/buy/, 'buy route exists');
  assert.match(server, /\/api\/customize\/equip/, 'equip route exists');
  const block = server.slice(server.indexOf("u.pathname === '/api/customize'"), server.indexOf('// The sign-up questions'));
  assert.doesNotMatch(block, /body\.(price|points|balance|rarity)/, 'the request body cannot set price, points, balance or rarity');
  assert.match(block, /customize\.buy\(email, itemId\)/, 'the service decides the price');
});
