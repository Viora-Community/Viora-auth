/* Viora Shop tests: server-side prices, one-time charges, credit packs and refunds of retired items. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRewardsService, rewardKey } from '../rewards.js';
import { createCreditService, creditKey } from '../credits.js';
import { createShopService, shopKey, CATALOG, CHARACTERS, CHARACTER_OPTIONS, RETIRED_PRICES, ShopError } from '../shop.js';

const E = 'shopper@example.test';

function setup(points = 0) {
  const store = new Map();
  const fail = new Set();
  const now = () => Date.parse('2026-12-13T10:00:00Z');
  const getJson = async key => (store.has(key) ? JSON.parse(store.get(key)) : null);
  const putJson = async (key, value) => { if (fail.has(key)) throw new Error('storage down'); store.set(key, JSON.stringify(value)); };
  const rewards = createRewardsService({ getJson, putJson, grantMembership: async () => ({ until: null }), now });
  const credits = createCreditService({ getJson, putJson, now, env: {} });
  const shop = createShopService({ getJson, putJson, rewards, credits, now, log: { error() {} } });
  if (points) store.set(rewardKey(E), JSON.stringify({ version: 1, email: E, points }));
  return { shop, credits, store, fail, points: () => JSON.parse(store.get(rewardKey(E))).points };
}

test('only the new characters are sold, no accessories, and every item is priced', () => {
  assert.deepEqual(Object.keys(CATALOG), ['credits', 'characters', 'themes', 'wallpapers', 'bubbles', 'fonts']);
  const all = Object.values(CATALOG).flat();
  assert.equal(new Set(all.map(i => i.id)).size, all.length);
  for (const item of all) assert.ok(item.name && item.description && Number.isInteger(item.price) && item.price > 0, item.id);
});

test('a look is charged once, then can be switched on and off', async () => {
  const c = setup(100);
  await assert.rejects(() => c.shop.equip(E, { kind: 'fonts', itemId: 'font-serif' }), e => e.status === 403);
  await c.shop.buy(E, 'font-serif');
  assert.equal(c.points(), 50);
  await assert.rejects(() => c.shop.buy(E, 'font-serif'), e => e instanceof ShopError && e.code === 'already_owned');
  assert.equal(c.points(), 50);
  assert.equal((await c.shop.equip(E, { kind: 'fonts', itemId: 'font-serif' })).equipped.fonts, 'font-serif');
  assert.equal((await c.shop.equip(E, { kind: 'fonts', itemId: null })).equipped.fonts, null);
  await assert.rejects(() => c.shop.equip(E, { kind: 'accessories', itemId: null }), e => e.status === 400);
});

test('every character is original, valid and can never collide with a retired refund', () => {
  assert.ok(CHARACTERS.length >= 6);
  for (const item of CHARACTERS) {
    assert.match(item.id, /^ch-[a-z]+$/);
    assert.equal(Object.hasOwn(RETIRED_PRICES, item.id), false, item.id + ' must not be refundable');
    for (const [key, value] of Object.entries(item.look)) assert.ok(CHARACTER_OPTIONS[key].some(o => o.id === value), item.id + ' ' + key);
    assert.deepEqual(Object.keys(item.look).sort(), Object.keys(CHARACTER_OPTIONS).sort(), item.id);
  }
  assert.deepEqual([...new Set(CHARACTERS.map(i => i.rarity))].sort(), ['Common', 'Epic', 'Legendary', 'Rare']);
});

test('a character is bought once, then its look can be changed for free with known ids only', async () => {
  const c = setup(1000);
  await assert.rejects(() => c.shop.customize(E, { itemId: 'ch-hana', look: { hairColor: 'sky' } }), e => e.status === 403);
  const view = await c.shop.buy(E, 'ch-hana');
  assert.equal(c.points(), 920);
  assert.deepEqual(view.owned.characters, ['ch-hana']);
  assert.deepEqual(view.options, CHARACTER_OPTIONS);
  await assert.rejects(() => c.shop.buy(E, 'ch-hana'), e => e.code === 'already_owned');
  const saved = await c.shop.customize(E, { itemId: 'ch-hana', look: { hairColor: 'sky', aura: 'stars' } });
  assert.deepEqual(saved.looks['ch-hana'], { hairColor: 'sky', aura: 'stars' });
  assert.equal(c.points(), 920, 'customizing is free');
  const again = await c.shop.customize(E, { itemId: 'ch-hana', look: { outfit: 'tech' } });
  assert.deepEqual(again.looks['ch-hana'], { hairColor: 'sky', aura: 'stars', outfit: 'tech' }, 'changes merge');
  for (const bad of [{ hairColor: 'rainbow' }, { cape: 'red' }, { hairColor: 7 }, { hairColor: { id: 'sky' } }, [], null, 'x'])
    await assert.rejects(() => c.shop.customize(E, { itemId: 'ch-hana', look: bad }), e => e.status === 400, JSON.stringify(bad));
  await assert.rejects(() => c.shop.customize(E, { itemId: 'font-serif', look: { aura: 'none' } }), e => e.status === 404);
  assert.deepEqual((await c.shop.status(E)).looks['ch-hana'], { hairColor: 'sky', aura: 'stars', outfit: 'tech' });
  assert.equal((await c.shop.equip(E, { kind: 'characters', itemId: 'ch-hana' })).equipped.characters, 'ch-hana');
  await assert.rejects(() => c.shop.equip(E, { kind: 'characters', itemId: 'ch-ren' }), e => e.status === 403);
});

test('a stored look is cleaned of unknown ids, and buying a new character never triggers a refund', async () => {
  const c = setup(500);
  c.store.set(shopKey(E), JSON.stringify({ owned: { characters: ['ch-ren', 'nova'] }, looks: { 'ch-ren': { hairColor: 'flame', aura: 'laser', cape: 'x' }, 'ch-mio': { aura: 'stars' } } }));
  const view = await c.shop.status(E);
  assert.equal(view.points, 500, 'nothing is refunded for ch- ids');
  assert.equal(view.refund, null);
  assert.deepEqual(view.owned.characters, ['ch-ren']);
  assert.deepEqual(view.looks, { 'ch-ren': { hairColor: 'flame' } });
});

test('a credit pack adds bonus credits, and a retry never charges twice', async () => {
  const c = setup(100);
  const results = await Promise.all(Array.from({ length: 5 }, () => c.shop.buy(E, 'credits-10', { requestId: 'request-1' })));
  assert.equal(results.at(-1).points, 70);
  assert.equal((await c.credits.status(E)).bonus, 10);
  await c.shop.buy(E, 'credits-10', { requestId: 'request-2' });
  assert.equal(c.points(), 40);
  assert.equal((await c.credits.status(E)).bonus, 20);
  assert.equal((await c.credits.status(E)).recent[0].type, 'purchase');
});

test('credits are not sold without points, a request id, or to unlimited accounts', async () => {
  const c = setup(20);
  await assert.rejects(() => c.shop.buy(E, 'credits-10', { requestId: 'request-1' }), e => e.status === 402);
  await assert.rejects(() => c.shop.buy(E, 'credits-10'), e => e.code === 'missing_request_id');
  await assert.rejects(() => c.shop.buy(E, 'credits-10', { requestId: 'request-1', unlimited: true }), e => e.code === 'unlimited');
  assert.equal(c.points(), 20);
  assert.equal(c.store.has(creditKey(E)), false);
});

test('points come back when the credits cannot be saved', async () => {
  const c = setup(100);
  c.fail.add(creditKey(E));
  await assert.rejects(() => c.shop.buy(E, 'credits-10', { requestId: 'request-1' }));
  assert.equal(c.points(), 100);
});

test('retired characters and accessories are refunded exactly once', async () => {
  const c = setup(5);
  c.store.set(shopKey(E), JSON.stringify({
    owned: { characters: ['nova', 'pulse'], accessories: ['cap'], themes: ['cyberpunk'] },
    equipped: { character: 'pulse', theme: 'cyberpunk', accessories: { hat: 'cap' } }
  }));
  const [a, b] = await Promise.all([c.shop.status(E), c.shop.status(E)]);
  assert.equal(a.points, 155);
  assert.equal(b.points, 155);
  assert.equal(a.refund.points, 150);
  assert.deepEqual(a.owned.themes, ['cyberpunk']);
  assert.equal(a.equipped.themes, 'cyberpunk', 'the applied theme survives');
});

test('the API never takes a price, a balance or a credit amount from the browser', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const block = server.slice(server.indexOf("u.pathname === '/api/shop'"), server.indexOf('// The sign-up questions'));
  assert.match(block, /shop\.buy\(email, itemId/);
  assert.match(block, /shop\.customize\(email, \{ itemId/);
  assert.doesNotMatch(block, /body\.(price|points|balance|credits|amount|unlimited)/);
});
