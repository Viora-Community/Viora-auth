/* Viora Shop: what Viora Points can buy, and what each account owns.

   Storage
   - customize/<sha256(email)>.json   owned items and what is switched on (same object the old shop used)

   Trust
   Prices and ownership live only on the server. The browser sends an item id; this module looks up the real
   price, checks the balance in the Rewards state, and deducts points inside the same per-account Rewards lock.

   Items
   Characters, themes, wallpapers, bubble styles and fonts are bought once. Credit packs can be bought again and again: each
   purchase carries a request id, so a retry can never charge twice.

   Characters
   Original anime-style characters (ids start with "ch-"). A character is bought once; how it looks (hair, eyes, outfit,
   accessory, expression, aura) is then free to change. The browser sends option ids and the server checks every one
   against CHARACTER_OPTIONS, so nothing but known ids is ever stored.

   Retired items
   The first generation of characters and accessories was retired. Whoever paid points for one got them back, once, the
   first time their collection was read. The new "ch-" ids are not in RETIRED_PRICES, so they are never refunded. */
import crypto from 'node:crypto';

export const SHOP_PREFIX = 'customize/';
export const SHOP_VERSION = 2;

export const shopKey = email => SHOP_PREFIX + crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex') + '.json';

/** Price paid for each retired character and accessory. Only used to refund them. */
export const RETIRED_PRICES = { pulse: 120, orbit: 300, bolt: 60, kilo: 150, vega: 340, momo: 50, bibi: 130, poppy: 280, aria: 140, fable: 320, drake: 600, echo: 160, rift: 360, zenith: 650, aurora: 700, oni: 750, infinity: 900, cap: 30, crown: 200, shades: 40, visor: 90, buds: 60, studio: 110, halfmask: 50, onimask: 180, bob: 40, flamehair: 150, hoodie: 50, royal: 220, armor: 190, pixie: 120, pack: 140, boots: 90, cyberwings: 350, glow: 80, plasma: 260, sparkles: 90, orbitrings: 240, sunsetbg: 70, nebula: 200 };

const theme = (id, name, rarity, price, description, vars, extra = {}) => ({
  id, name, kind: 'themes', rarity, price, description, vars, ...extra
});
const look = (kind, id, name, rarity, price, description) => ({ id, name, kind, rarity, price, description });
const pack = (id, name, rarity, price, credits, description) => ({ id, name, kind: 'credits', rarity, price, credits, description });

export const THEMES = [
  theme('midnight', 'Midnight Dark', 'Rare', 60, 'Deep blue-black panels with a soft violet light.', { bg: '#090b12', panel: '#10131f', raised: '#181c2d', line: '#272c44', text: '#f2f3fa', muted: '#a6aac2', accent: '#8b7bff', accent2: '#5577ff', onAccent: '#ffffff' }),
  theme('cyberpunk', 'Cyberpunk', 'Epic', 100, 'Hot pink and electric cyan over a dark city.', { bg: '#0b0714', panel: '#140d22', raised: '#241435', line: '#3b2355', text: '#fdf3ff', muted: '#c3a6d8', accent: '#ff2fb9', accent2: '#00e5ff', onAccent: '#12000c' }),
  theme('neonblue', 'Neon Blue', 'Epic', 90, 'Cold blue light with clean glass panels.', { bg: '#050b14', panel: '#0a1422', raised: '#102033', line: '#1d3550', text: '#eaf6ff', muted: '#8fb3cc', accent: '#2ea8ff', accent2: '#00e5d0', onAccent: '#001018' }),
  theme('purplegalaxy', 'Purple Galaxy', 'Epic', 120, 'A violet nebula with pink starlight.', { bg: '#0c0718', panel: '#150d26', raised: '#211338', line: '#342050', text: '#f8f1ff', muted: '#c0a8dd', accent: '#a855f7', accent2: '#ec4899', onAccent: '#ffffff' }),
  theme('amoled', 'AMOLED Black', 'Rare', 80, 'True black panels for pure contrast and less power.', { bg: '#000000', panel: '#050505', raised: '#0d0d0d', line: '#1f1f1f', text: '#f5f5f5', muted: '#9a9a9a', accent: '#7c5cff', accent2: '#22d3ee', onAccent: '#ffffff' }),
  theme('auroratheme', 'Aurora', 'Epic', 140, 'Green and blue light over a polar night.', { bg: '#04110f', panel: '#081b17', raised: '#0f2a24', line: '#1d443b', text: '#edfff9', muted: '#9bd0c2', accent: '#35e0b0', accent2: '#6aa8ff', onAccent: '#001410' }),
  theme('sunset', 'Sunset', 'Epic', 100, 'Orange and rose light at the end of the day.', { bg: '#1a0f14', panel: '#241318', raised: '#341a21', line: '#4d2730', text: '#fff1e8', muted: '#d6a99c', accent: '#ff7a45', accent2: '#ff3d7f', onAccent: '#1a0a06' }),
  theme('minimalist', 'Minimalist', 'Rare', 60, 'Quiet white space with one indigo accent.', { bg: '#f7f7f9', panel: '#ffffff', raised: '#efeff3', line: '#e3e3ea', text: '#17171f', muted: '#6b6b78', accent: '#5b5bd6', accent2: '#8b5cf6', onAccent: '#ffffff' }),
  theme('futuristic', 'Futuristic', 'Legendary', 150, 'A clean starship console in cyan and violet.', { bg: '#050a12', panel: '#0a121e', raised: '#111d2d', line: '#1d3046', text: '#eaf6ff', muted: '#8fb3cc', accent: '#00d4ff', accent2: '#8b5cf6', onAccent: '#001018' })
];

export const WALLPAPERS = [
  look('wallpapers', 'wall-grid', 'Blueprint Grid', 'Common', 40, 'A fine drafting grid behind your chat.'),
  look('wallpapers', 'wall-dots', 'Dot Matrix', 'Common', 40, 'Soft dots, quiet and tidy.'),
  look('wallpapers', 'wall-dusk', 'Dusk Glow', 'Rare', 90, 'Warm light rising from the bottom of the screen.'),
  look('wallpapers', 'wall-nebula', 'Nebula', 'Epic', 160, 'Violet and blue clouds drifting in the corners.')
];

export const BUBBLES = [
  look('bubbles', 'bubble-outline', 'Outline', 'Common', 30, 'Your messages in a clean accent outline.'),
  look('bubbles', 'bubble-gradient', 'Gradient', 'Rare', 80, 'Your messages on a two-colour gradient.'),
  look('bubbles', 'bubble-neon', 'Neon', 'Epic', 140, 'Your messages with a glowing edge.')
];

export const FONTS = [
  look('fonts', 'font-serif', 'Editorial Serif', 'Common', 50, 'A bookish serif for the whole app.'),
  look('fonts', 'font-rounded', 'Rounded', 'Rare', 70, 'Friendly rounded letters where your device has them.'),
  look('fonts', 'font-mono', 'Terminal Mono', 'Rare', 70, 'Everything in a crisp monospace.')
];

export const CREDIT_PACKS = [
  pack('credits-10', '10 credits', 'Common', 30, 10, 'A quick top-up.'),
  pack('credits-30', '30 credits', 'Rare', 80, 30, 'Enough for a long session.'),
  pack('credits-100', '100 credits', 'Epic', 240, 100, 'The best rate per credit.')
];

const hero = (id, name, rarity, price, description, look) => ({ id, name, kind: 'characters', rarity, price, description, look });

/** Everything a character can wear. The browser draws these; the server only accepts the ids. */
export const CHARACTER_OPTIONS = {
  hairStyle: [{ id: 'bob', name: 'Bob' }, { id: 'long', name: 'Long' }, { id: 'twin', name: 'Twin tails' }, { id: 'spiky', name: 'Spiky' }],
  hairColor: [
    { id: 'ink', name: 'Ink', hex: '#232339' }, { id: 'sakura', name: 'Sakura', hex: '#ff9ec7' }, { id: 'sky', name: 'Sky', hex: '#6fc3ff' },
    { id: 'mint', name: 'Mint', hex: '#5fe3b0' }, { id: 'sun', name: 'Sun', hex: '#ffcf5c' }, { id: 'flame', name: 'Flame', hex: '#ff6b4a' },
    { id: 'violet', name: 'Violet', hex: '#9b7bff' }, { id: 'snow', name: 'Snow', hex: '#eef1ff' }
  ],
  eyeColor: [
    { id: 'amber', name: 'Amber', hex: '#f5a524' }, { id: 'azure', name: 'Azure', hex: '#2f9bff' }, { id: 'jade', name: 'Jade', hex: '#22c58b' },
    { id: 'rose', name: 'Rose', hex: '#f2538f' }, { id: 'violet', name: 'Violet', hex: '#8b5cf6' }, { id: 'ruby', name: 'Ruby', hex: '#e5384f' }
  ],
  outfit: [
    { id: 'academy', name: 'Academy', main: '#26346b', trim: '#f4f6ff' }, { id: 'street', name: 'Streetwear', main: '#2d2d44', trim: '#ff4fa3' },
    { id: 'kimono', name: 'Kimono', main: '#c2185b', trim: '#ffd166' }, { id: 'tech', name: 'Techwear', main: '#16222f', trim: '#19e3ff' },
    { id: 'mage', name: 'Mage robe', main: '#4527a0', trim: '#ffca28' }, { id: 'royal', name: 'Royal', main: '#f3efff', trim: '#7c5cff' }
  ],
  accessory: [{ id: 'none', name: 'None' }, { id: 'ribbon', name: 'Ribbon' }, { id: 'headphones', name: 'Headphones' }, { id: 'catears', name: 'Cat ears' }, { id: 'halo', name: 'Halo' }, { id: 'visor', name: 'Visor' }],
  expression: [{ id: 'smile', name: 'Smile' }, { id: 'cool', name: 'Cool' }, { id: 'wink', name: 'Wink' }, { id: 'wow', name: 'Wow' }],
  aura: [{ id: 'none', name: 'None' }, { id: 'sakura', name: 'Sakura petals' }, { id: 'stars', name: 'Stars' }, { id: 'flame', name: 'Flame' }, { id: 'frost', name: 'Frost' }]
};
export const LOOK_KEYS = Object.keys(CHARACTER_OPTIONS);
const optionIds = key => new Set(CHARACTER_OPTIONS[key].map(option => option.id));
const OPTION_IDS = Object.fromEntries(LOOK_KEYS.map(key => [key, optionIds(key)]));
const appearance = (hairStyle, hairColor, eyeColor, outfit, accessory, expression, aura) => ({ hairStyle, hairColor, eyeColor, outfit, accessory, expression, aura });

export const CHARACTERS = [
  hero('ch-hana', 'Hana', 'Common', 80, 'A cheerful student with a bright ribbon and a bigger smile.', appearance('bob', 'sakura', 'amber', 'academy', 'ribbon', 'smile', 'none')),
  hero('ch-ren', 'Ren', 'Common', 90, 'Headphones on, hood down, always one song from done.', appearance('spiky', 'ink', 'azure', 'street', 'headphones', 'cool', 'none')),
  hero('ch-mio', 'Mio', 'Rare', 160, 'A playful twin-tail with cat ears and a wink for everyone.', appearance('twin', 'sky', 'rose', 'kimono', 'catears', 'wink', 'stars')),
  hero('ch-kaito', 'Kaito', 'Rare', 180, 'Cool-headed techwear pilot with a frosted visor.', appearance('spiky', 'snow', 'ruby', 'tech', 'visor', 'cool', 'frost')),
  hero('ch-yuna', 'Yuna', 'Epic', 320, 'A young mage whose halo glows brighter under the stars.', appearance('long', 'violet', 'violet', 'mage', 'halo', 'smile', 'stars')),
  hero('ch-sora', 'Sora', 'Epic', 350, 'Calm and graceful, with long mint hair that drifts like petals.', appearance('long', 'mint', 'jade', 'royal', 'none', 'smile', 'sakura')),
  hero('ch-akane', 'Akane', 'Legendary', 600, 'Twin tails of living flame and a kimono made for festivals.', appearance('twin', 'flame', 'ruby', 'kimono', 'ribbon', 'wink', 'flame')),
  hero('ch-lumen', 'Lumen', 'Legendary', 650, 'A silver-haired royal wrapped in frost and a quiet halo.', appearance('long', 'snow', 'azure', 'royal', 'halo', 'cool', 'frost'))
];

export const CATALOG = { credits: CREDIT_PACKS, characters: CHARACTERS, themes: THEMES, wallpapers: WALLPAPERS, bubbles: BUBBLES, fonts: FONTS };
/** The kinds that are bought once and then switched on or off. */
export const EQUIP_KINDS = ['characters', 'themes', 'wallpapers', 'bubbles', 'fonts'];
const ITEM_BY_ID = new Map(Object.values(CATALOG).flat().map(item => [item.id, item]));
export const findItem = id => ITEM_BY_ID.get(String(id || '')) || null;

export class ShopError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const perKind = value => Object.fromEntries(EQUIP_KINDS.map(kind => [kind, value()]));

/** Keeps only items that are still sold and repairs what is switched on. */
export function cleanState(raw, email, nowIso) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const state = {
    version: SHOP_VERSION, email, owned: perKind(() => []), equipped: perKind(() => null),
    refund: source.refund && Number.isInteger(source.refund.points) ? source.refund : null, looks: {},
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : nowIso, updatedAt: nowIso
  };
  /* The old object stored the applied theme as equipped.theme. */
  const equipped = { themes: source.equipped?.theme, ...(source.equipped || {}) };
  for (const kind of EQUIP_KINDS) {
    const ids = Array.isArray(source.owned?.[kind]) ? source.owned[kind] : [];
    state.owned[kind] = [...new Set(ids.filter(id => ITEM_BY_ID.get(id)?.kind === kind))];
    if (state.owned[kind].includes(equipped[kind])) state.equipped[kind] = equipped[kind];
  }
  /* A saved look only survives for an owned character, and only the option ids that still exist. */
  for (const id of state.owned.characters) {
    const saved = cleanLook(source.looks?.[id]);
    if (saved) state.looks[id] = saved;
  }
  return state;
}

/** Keeps only known option ids. Returns null when nothing valid is left. */
export function cleanLook(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of LOOK_KEYS) if (typeof raw[key] === 'string' && OPTION_IDS[key].has(raw[key])) out[key] = raw[key];
  return Object.keys(out).length ? out : null;
}

/** Points owed for retired items in a stored object that has not been refunded yet. */
export function retiredRefund(raw) {
  if (!raw || raw.refund) return 0;
  const ids = [...(Array.isArray(raw.owned?.characters) ? raw.owned.characters : []), ...(Array.isArray(raw.owned?.accessories) ? raw.owned.accessories : [])];
  return [...new Set(ids)].reduce((sum, id) => sum + (Object.hasOwn(RETIRED_PRICES, id) ? RETIRED_PRICES[id] : 0), 0);
}

export function createShopService({ getJson, putJson, rewards, credits, now = () => Date.now(), ready = () => true, log = console } = {}) {
  if (!rewards || typeof rewards.withLock !== 'function') throw new Error('the shop needs the rewards service');
  if (!credits || typeof credits.purchase !== 'function') throw new Error('the shop needs the credit service');
  const iso = () => new Date(now()).toISOString();
  const save = async state => { state.updatedAt = iso(); await putJson(shopKey(state.email), state); };

  /* Call only while holding the account's rewards lock. */
  async function load(email) {
    const raw = await getJson(shopKey(email));
    const state = cleanState(raw, email, iso());
    const owed = retiredRefund(raw);
    if (!owed) return state;
    state.refund = { points: owed, at: iso() };
    await save(state); // marked before paying, so it can never be paid twice
    try { await rewards.creditLocked(email, owed); }
    catch (error) { await putJson(shopKey(email), raw); throw error; }
    return state;
  }

  async function view(state, { unlimited = false } = {}) {
    const config = await credits.getConfig();
    return {
      points: await rewards.balanceLocked(state.email),
      catalog: CATALOG,
      options: CHARACTER_OPTIONS,
      looks: state.looks,
      owned: state.owned,
      equipped: state.equipped,
      refund: state.refund,
      creditSales: { available: config.enabled && !unlimited, reason: !config.enabled ? 'Credits are switched off right now, so there is nothing to buy.' : unlimited ? 'Your account already has unlimited credits.' : null },
      serverTime: iso()
    };
  }

  async function status(email, options) {
    return rewards.withLock(email, async () => view(await load(email), options));
  }

  async function refundPoints(email, amount) {
    try { await rewards.creditLocked(email, amount); }
    catch (error) { log.error('[shop] could not refund points after a failed purchase:', error?.message || error); }
  }

  async function takePoints(email, item) {
    const points = await rewards.balanceLocked(email);
    if (points < item.price) throw new ShopError(402, 'not_enough_points', 'This costs ' + item.price + ' Viora Points. You have ' + points + '.', { itemId: item.id, price: item.price, points });
    await rewards.debitLocked(email, item.price);
  }

  async function buy(email, itemId, { requestId = '', unlimited = false } = {}) {
    const item = findItem(itemId);
    if (!item) throw new ShopError(404, 'unknown_item', 'That item does not exist.');
    return rewards.withLock(email, async () => {
      const state = await load(email);
      if (item.kind === 'credits') {
        if (!/^[A-Za-z0-9:_.-]{6,120}$/.test(requestId)) throw new ShopError(400, 'missing_request_id', 'Reload the shop and try again.');
        const config = await credits.getConfig();
        if (!config.enabled) throw new ShopError(409, 'credits_off', 'Credits are switched off right now.');
        if (unlimited) throw new ShopError(409, 'unlimited', 'Your account already has unlimited credits.');
        if (!(await credits.hasPurchase(email, requestId))) {
          await takePoints(email, item);
          try { await credits.purchase(email, { amount: item.credits, requestId, note: 'Bought ' + item.name + ' for ' + item.price + ' Viora Points.' }); }
          catch (error) { await refundPoints(email, item.price); throw error; }
        }
        return view(state, { unlimited });
      }
      if (state.owned[item.kind].includes(item.id)) throw new ShopError(409, 'already_owned', 'You already own this item.', { itemId: item.id });
      await takePoints(email, item);
      state.owned[item.kind].push(item.id);
      try { await save(state); }
      catch (error) { await refundPoints(email, item.price); throw error; }
      return view(state, { unlimited });
    });
  }

  /** Switch an owned item on, or pass a null item id to go back to the default look. */
  async function equip(email, { kind, itemId = null } = {}, options) {
    if (!EQUIP_KINDS.includes(kind)) throw new ShopError(400, 'unknown_kind', 'Choose a character, theme, wallpaper, bubble style or font.');
    return rewards.withLock(email, async () => {
      const state = await load(email);
      const id = itemId || null;
      if (id !== null) {
        if (findItem(id)?.kind !== kind) throw new ShopError(404, 'unknown_item', 'That item does not exist.');
        if (!state.owned[kind].includes(id)) throw new ShopError(403, 'not_owned', 'Buy this before you use it.');
      }
      state.equipped[kind] = id;
      await save(state);
      return view(state, options);
    });
  }

  /** Free: change how an owned character looks. Every value must be a known option id. */
  async function customize(email, { itemId, look: wanted } = {}, options) {
    if (findItem(itemId)?.kind !== 'characters') throw new ShopError(404, 'unknown_item', 'That character does not exist.');
    if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted)) throw new ShopError(400, 'bad_look', 'Choose how the character should look.');
    for (const [key, value] of Object.entries(wanted)) {
      if (!LOOK_KEYS.includes(key) || typeof value !== 'string' || !OPTION_IDS[key].has(value)) throw new ShopError(400, 'bad_look', 'That style is not available.', { key });
    }
    return rewards.withLock(email, async () => {
      const state = await load(email);
      if (!state.owned.characters.includes(itemId)) throw new ShopError(403, 'not_owned', 'Buy this character before you change its look.');
      state.looks[itemId] = { ...(state.looks[itemId] || {}), ...wanted };
      await save(state);
      return view(state, options);
    });
  }

  return { ready, status, buy, equip, customize };
}
