/* Viora Shop tests: server-side prices, one-time charges, credit packs and refunds of retired items. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRewardsService, rewardKey } from '../rewards.js';
import { createCreditService, creditKey } from '../credits.js';
import { createShopService, shopKey, CATALOG, ShopError } from '../shop.js';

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

test('no characters or accessories are sold, and every item is priced', () => {
  assert.deepEqual(Object.keys(CATALOG), ['credits', 'themes', 'wallpapers', 'bubbles', 'fonts']);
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
  await assert.rejects(() => c.shop.equip(E, { kind: 'characters', itemId: null }), e => e.status === 400);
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
  assert.doesNotMatch(block, /body\.(price|points|balance|credits|amount|unlimited)/);
});
