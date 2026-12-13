/* Viora Themes & rewards: the shop catalog and each account's collection.

   Storage
   - customize/<sha256(email)>.json   owned themes, chat bubbles, wallpapers and fonts, plus what is applied

   Trust
   Prices, rarity and ownership live only on the server. The browser sends an item id; this module looks up the
   real price, checks the balance in the Rewards state, and deducts points inside the same per-account Rewards
   lock. A browser cannot set a balance, a price or an owned item.

   Idempotency
   Buying an owned item is refused (409) before any points move, so a retry can never charge twice. Applying is
   free and only accepts items the account already owns. "Reset" goes back to the original look and keeps
   everything that was bought.

   Retired items
   Characters and accessories are no longer sold. The first time an account that bought some is read, their full
   price goes back to its Viora Points, once. */
import crypto from 'node:crypto';

export const CUSTOMIZE_PREFIX = 'customize/';
export const CUSTOMIZE_VERSION = 2;

export const customizeKey = email => CUSTOMIZE_PREFIX + crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex') + '.json';

/* What the retired items cost, so they can be refunded. */
export const RETIRED_PRICES = {
  pulse: 120, orbit: 300, bolt: 60, kilo: 150, vega: 340, momo: 50, bibi: 130, poppy: 280, aria: 140, fable: 320,
  drake: 600, echo: 160, rift: 360, zenith: 650, aurora: 700, oni: 750, infinity: 900,
  cap: 30, crown: 200, shades: 40, visor: 90, buds: 60, studio: 110, halfmask: 50, onimask: 180, bob: 40, flamehair: 150,
  hoodie: 50, royal: 220, armor: 190, pixie: 120, pack: 140, boots: 90, cyberwings: 350, glow: 80, plasma: 260,
  sparkles: 90, orbitrings: 240, sunsetbg: 70, nebula: 200
};

const theme = (id, name, rarity, price, description, vars, extra = {}) => ({
  id, name, kind: 'themes', rarity, price, description, vars, ...extra
});
const extraItem = kind => (id, name, rarity, price, description) => ({ id, name, kind, rarity, price, description });
const bubble = extraItem('bubbles'), wallpaper = extraItem('wallpapers'), font = extraItem('fonts');

export const THEMES = [
  theme('midnight', 'Midnight Dark', 'Rare', 60, 'Deep blue-black panels with a soft violet light.', { bg: '#090b12', panel: '#10131f', raised: '#181c2d', line: '#272c44', text: '#f2f3fa', muted: '#a6aac2', accent: '#8b7bff', accent2: '#5577ff', onAccent: '#ffffff' }),
  theme('cyberpunk', 'Cyberpunk', 'Epic', 100, 'Hot pink and electric cyan over a dark city.', { bg: '#0b0714', panel: '#140d22', raised: '#241435', line: '#3b2355', text: '#fdf3ff', muted: '#c3a6d8', accent: '#ff2fb9', accent2: '#00e5ff', onAccent: '#12000c' }),
  theme('neonblue', 'Neon Blue', 'Epic', 90, 'Cold blue light with clean glass panels.', { bg: '#050b14', panel: '#0a1422', raised: '#102033', line: '#1d3550', text: '#eaf6ff', muted: '#8fb3cc', accent: '#2ea8ff', accent2: '#00e5d0', onAccent: '#001018' }),
  theme('purplegalaxy', 'Purple Galaxy', 'Epic', 120, 'A violet nebula with pink starlight.', { bg: '#0c0718', panel: '#150d26', raised: '#211338', line: '#342050', text: '#f8f1ff', muted: '#c0a8dd', accent: '#a855f7', accent2: '#ec4899', onAccent: '#ffffff' }),
  theme('amoled', 'AMOLED Black', 'Rare', 80, 'True black panels for pure contrast and less power.', { bg: '#000000', panel: '#050505', raised: '#0d0d0d', line: '#1f1f1f', text: '#f5f5f5', muted: '#9a9a9a', accent: '#7c5cff', accent2: '#22d3ee', onAccent: '#ffffff' }),
  theme('auroratheme', 'Aurora', 'Epic', 140, 'Green and blue light over a polar night.', { bg: '#04110f', panel: '#081b17', raised: '#0f2a24', line: '#1d443b', text: '#edfff9', muted: '#9bd0c2', accent: '#35e0b0', accent2: '#6aa8ff', onAccent: '#001410' }),
  theme('sunset', 'Sunset', 'Epic', 100, 'Orange and rose light at the end of the day.', { bg: '#1a0f14', panel: '#241318', raised: '#341a21', line: '#4d2730', text: '#fff1e8', muted: '#d6a99c', accent: '#ff7a45', accent2: '#ff3d7f', onAccent: '#1a0a06' }),
  theme('minimalist', 'Minimalist', 'Rare', 60, 'Quiet white space with one indigo accent.', { bg: '#f7f7f9', panel: '#ffffff', raised: '#efeff3', line: '#e3e3ea', text: '#17171f', muted: '#6b6b78', accent: '#5b5bd6', accent2: '#8b5cf6', onAccent: '#ffffff' }),
  theme('futuristic', 'Futuristic', 'Legendary', 150, 'A clean starship console in cyan and violet.', { bg: '#050a12', panel: '#0a121e', raised: '#111d2d', line: '#1d3046', text: '#eaf6ff', muted: '#8fb3cc', accent: '#00d4ff', accent2: '#8b5cf6', onAccent: '#001018' }),
  theme('forest', 'Forest', 'Rare', 80, 'Deep pine panels with a fresh leaf accent.', { bg: '#0a120d', panel: '#101b13', raised: '#18281c', line: '#27402d', text: '#effaf0', muted: '#a3c1a8', accent: '#5fd07f', accent2: '#b5e655', onAccent: '#06140a' }),
  theme('rose', 'Rose', 'Rare', 80, 'A soft pink daytime look.', { bg: '#fff5f7', panel: '#ffffff', raised: '#fdeaef', line: '#f4d5dd', text: '#2b1219', muted: '#8a6570', accent: '#d6336c', accent2: '#f06595', onAccent: '#ffffff' }),
  theme('mocha', 'Mocha', 'Epic', 110, 'Warm coffee browns for late nights.', { bg: '#15100d', panel: '#1f1814', raised: '#2c221c', line: '#43342a', text: '#f7ede4', muted: '#c2ab9a', accent: '#d9a066', accent2: '#e8c39e', onAccent: '#1d1008' })
];

export const BUBBLES = [
  bubble('bubble-solid', 'Solid', 'Common', 40, 'Your messages in one bold accent colour.'),
  bubble('bubble-outline', 'Outline', 'Common', 40, 'A clean border with nothing behind it.'),
  bubble('bubble-gradient', 'Gradient', 'Rare', 90, 'Your messages fade from one accent to the other.'),
  bubble('bubble-neon', 'Neon', 'Epic', 140, 'A glowing edge around every message.')
];

export const WALLPAPERS = [
  wallpaper('wall-dots', 'Dot grid', 'Common', 50, 'A quiet grid of dots behind the chat.'),
  wallpaper('wall-blueprint', 'Blueprint', 'Rare', 80, 'Fine squared paper in your accent colour.'),
  wallpaper('wall-glow', 'Soft glow', 'Rare', 100, 'Two pools of light in opposite corners.'),
  wallpaper('wall-stars', 'Starfield', 'Epic', 160, 'A scatter of small stars.')
];

export const FONTS = [
  font('font-rounded', 'Rounded', 'Common', 40, 'Friendly, soft letters everywhere in the chat.'),
  font('font-serif', 'Serif', 'Common', 40, 'A bookish face for long answers.'),
  font('font-mono', 'Mono', 'Rare', 70, 'Every letter the same width, like a terminal.')
];

/* kind sent by the browser → catalog list */
export const SLOTS = { theme: 'themes', bubble: 'bubbles', wallpaper: 'wallpapers', font: 'fonts' };
export const CATALOG = { themes: THEMES, bubbles: BUBBLES, wallpapers: WALLPAPERS, fonts: FONTS };
const KINDS = Object.keys(CATALOG);
const ITEM_BY_ID = new Map(KINDS.flatMap(kind => CATALOG[kind]).map(item => [item.id, item]));

export const findItem = id => ITEM_BY_ID.get(String(id || '')) || null;

export class CustomizeError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const original = () => Object.fromEntries(Object.keys(SLOTS).map(slot => [slot, null]));

export function emptyState(email, nowIso) {
  return {
    version: CUSTOMIZE_VERSION, email,
    owned: Object.fromEntries(KINDS.map(kind => [kind, []])),
    equipped: original(),
    refund: null,
    createdAt: nowIso, updatedAt: nowIso
  };
}

/** Keeps only real items that belong to the matching kind, and repairs applied choices. */
export function cleanState(raw, email, nowIso) {
  const state = emptyState(email, nowIso);
  const source = raw && typeof raw === 'object' ? raw : {};
  for (const kind of KINDS) {
    const ids = Array.isArray(source.owned?.[kind]) ? source.owned[kind] : [];
    state.owned[kind] = [...new Set(ids.filter(id => ITEM_BY_ID.get(id)?.kind === kind))];
  }
  for (const [slot, kind] of Object.entries(SLOTS)) {
    const id = source.equipped?.[slot];
    if (ITEM_BY_ID.get(id)?.kind === kind && state.owned[kind].includes(id)) state.equipped[slot] = id;
  }
  if (source.refund && Number.isInteger(source.refund.points)) state.refund = source.refund;
  if (typeof source.createdAt === 'string') state.createdAt = source.createdAt;
  return state;
}

/** Points owed for retired items still listed on an account. */
export function retiredValue(raw) {
  const ids = ['characters', 'accessories'].flatMap(kind => (Array.isArray(raw?.owned?.[kind]) ? raw.owned[kind] : []));
  return [...new Set(ids)].reduce((sum, id) => sum + (Object.hasOwn(RETIRED_PRICES, id) ? RETIRED_PRICES[id] : 0), 0);
}

export function createCustomizeService({ getJson, putJson, rewards, now = () => Date.now(), ready = () => true, log = console } = {}) {
  if (!rewards || typeof rewards.withLock !== 'function') throw new Error('customize needs the rewards service');
  const save = async state => { state.updatedAt = new Date(now()).toISOString(); await putJson(customizeKey(state.email), state); };

  async function undoable(change, undo) {
    try { await change(); }
    catch (error) {
      try { await undo(); }
      catch (undoError) { log.error('[customize] could not undo a points change after a failed save:', undoError?.message || undoError); }
      throw error;
    }
  }

  /* Call only inside the account's rewards lock. */
  async function load(email) {
    const raw = await getJson(customizeKey(email));
    const state = cleanState(raw, email, new Date(now()).toISOString());
    const owed = state.refund ? 0 : retiredValue(raw);
    if (owed > 0) {
      await rewards.creditLocked(email, owed);
      state.refund = { points: owed, at: new Date(now()).toISOString() };
      await undoable(() => save(state), () => rewards.debitLocked(email, owed));
    }
    return state;
  }

  function view(state, points) {
    return {
      points,
      catalog: CATALOG,
      owned: state.owned,
      equipped: state.equipped,
      refund: state.refund,
      serverTime: new Date(now()).toISOString()
    };
  }

  /** The account's collection and its live Viora Points balance. */
  async function status(email) {
    return rewards.withLock(email, async () => {
      const state = await load(email);
      return view(state, await rewards.balanceLocked(email));
    });
  }

  /** Buy one catalog item. Prices and ownership are checked under the same lock as the points change. */
  async function buy(email, itemId) {
    const item = findItem(itemId);
    if (!item) throw new CustomizeError(404, 'unknown_item', 'That item does not exist.');
    return rewards.withLock(email, async () => {
      const state = await load(email);
      if (state.owned[item.kind].includes(item.id)) throw new CustomizeError(409, 'already_owned', 'You already own this item.', { itemId: item.id });
      const points = await rewards.balanceLocked(email);
      if (points < item.price) throw new CustomizeError(402, 'not_enough_points', 'This item costs ' + item.price + ' Viora Points. You have ' + points + '.', { itemId: item.id, price: item.price, points });
      const left = await rewards.debitLocked(email, item.price);
      state.owned[item.kind].push(item.id);
      await undoable(() => save(state), () => rewards.creditLocked(email, item.price));
      return view(state, left);
    });
  }

  /** Apply an owned item, or pass a null id to restore that part. kind 'reset' restores the whole original look. */
  async function equip(email, { kind, itemId = null } = {}) {
    return rewards.withLock(email, async () => {
      const state = await load(email);
      if (kind === 'reset') state.equipped = original();
      else {
        if (!Object.hasOwn(SLOTS, kind)) throw new CustomizeError(400, 'unknown_kind', 'Choose a theme, chat bubble, wallpaper or font.');
        const id = itemId === '' ? null : itemId;
        if (id !== null) {
          if (findItem(id)?.kind !== SLOTS[kind]) throw new CustomizeError(404, 'unknown_item', 'That item does not exist.');
          if (!state.owned[SLOTS[kind]].includes(id)) throw new CustomizeError(403, 'not_owned', 'Unlock this before you apply it.');
        }
        state.equipped[kind] = id;
      }
      await save(state);
      return view(state, await rewards.balanceLocked(email));
    });
  }

  return { ready, status, buy, equip };
}
