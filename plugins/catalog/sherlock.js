/* Sherlock username search, served by the separate "sherlock-website" service (github.com/Viora-Community/Osint-).
   It needs no sign-in from the person: the service is shared, so this plugin is always on (auth type "none").
   Everything goes server to server. The browser never talks to the Sherlock service and never sees its address or key.
   Environment (Render, viora-auth):
     SHERLOCK_URL      optional, default https://sherlock-website.onrender.com
     SHERLOCK_API_KEY  optional shared secret, same value as VIORA_API_KEY on the Sherlock service. With it each Viora user gets
                       their own search allowance there; without it every user shares the one allowance of this server's address. */
import { PluginError } from '../errors.js';

const DEFAULT_URL = 'https://sherlock-website.onrender.com';
const USERNAME = '^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,37}[A-Za-z0-9_])?$';
const SEARCH_ID = '^[A-Za-z0-9_-]{10,64}$';
const MAX_FOUND = 150;

export const serviceUrl = (env = process.env) => {
  const value = String(env.SHERLOCK_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+/i.test(value) ? value : DEFAULT_URL;
};
const number = (value, fallback, low, high) => { const n = Number(value); return Number.isFinite(n) ? Math.max(low, Math.min(high, n)) : fallback; };
const timing = env => ({ pollMs: number(env.SHERLOCK_POLL_MS, 2500, 50, 10000), waitMs: number(env.SHERLOCK_WAIT_MS, 80000, 100, 150000) });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clip = (value, n) => { const s = String(value ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

/** Answers from the Sherlock service are mapped to our own error codes, so the model and the person only see these. */
function mapError(status, body, retryAfter) {
  const message = clip(body?.error?.message, 200);
  const when = retryAfter ? ` Try again in about ${Math.max(1, Math.round(Number(retryAfter) / 60))} min.` : '';
  if (status === 422) return new PluginError('invalid_input', message || 'That username is not valid.', 400);
  if (status === 429) return new PluginError('provider_rate_limited', `The username search has reached its limit for now.${when}`, 429);
  if (status === 503 && body?.error?.code === 'busy') return new PluginError('provider_busy', 'Other username searches are running right now. Try again in a minute.', 503);
  if (status === 404) return new PluginError('not_found', 'That search expired. Start a new one.', 404);
  return new PluginError('provider_unavailable', 'The username search service is not available right now. Try again shortly.', 502);
}

/** One call to the Sherlock service. The first call after the service slept can be slow, so the start request waits longer. */
async function call(ctx, path, { method = 'GET', body, timeoutMs = 25000 } = {}) {
  const headers = { Accept: 'application/json', 'User-Agent': 'Viora-Plugins/1.0', ...(body ? { 'Content-Type': 'application/json' } : {}) };
  const key = String(ctx.env.SHERLOCK_API_KEY || '').trim();
  if (key && ctx.uid) { headers['X-Viora-Key'] = key; headers['X-Viora-User'] = ctx.uid; }
  let response;
  try {
    response = await ctx.fetch(serviceUrl(ctx.env) + path, { method, headers, signal: AbortSignal.timeout(timeoutMs), ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch (error) {
    throw new PluginError('network_error', error?.name === 'TimeoutError' ? 'The username search service did not answer in time. It may be waking up; try again in a minute.' : 'Could not reach the username search service.', 502);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw mapError(response.status, data, response.headers.get('retry-after'));
  if (!data || typeof data !== 'object') throw new PluginError('provider_error', 'The username search service sent an unreadable answer.', 502);
  return data;
}

/** Reads a search until it finishes or the wait runs out, then reports what is known so far. */
async function follow(ctx, id) {
  const { pollMs, waitMs } = timing(ctx.env);
  const deadline = Date.now() + waitMs;
  const found = [];
  let since = 0, snap;
  for (;;) {
    snap = await call(ctx, `/api/search/${encodeURIComponent(id)}?since=${since}`);
    const batch = Array.isArray(snap.results) ? snap.results : [];
    for (const item of batch) if (item?.status === 'found' && item.url) found.push({ site: clip(item.site, 80), url: clip(item.url, 300) });
    since = Number.isInteger(snap.next) ? snap.next : since + batch.length;
    ctx.progress?.({
      username: clip(snap.username, 40), state: clip(snap.state, 20), search_id: clip(snap.id, 64),
      checked: Number.isInteger(snap.completed) ? snap.completed : 0, total: Number.isInteger(snap.total) ? snap.total : 0,
      found_count: found.length, found: found.slice(0, MAX_FOUND)
    });
    if (snap.state !== 'running' || Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  return summarize(snap, found);
}

function summarize(snap, found) {
  const complete = snap.state !== 'running';
  const counts = snap.counts || {};
  const notes = [];
  if (!complete) notes.push('The search is still running. Call get_search_results with this search_id to wait for more.');
  if (snap.state === 'timed_out') notes.push('The search hit its time limit, so sites not reached are not covered.');
  if (found.length > MAX_FOUND) notes.push(`Only the first ${MAX_FOUND} profiles are listed.`);
  notes.push('A found profile only means a page exists at that username on that site. It does not show that the account belongs to any particular person.');
  return {
    search_id: clip(snap.id, 64), username: clip(snap.username, 40), state: clip(snap.state, 20), complete,
    checked: Number.isInteger(snap.completed) ? snap.completed : 0, total: Number.isInteger(snap.total) ? snap.total : 0,
    found_count: found.length, unverified_count: Number(counts.unverified) || 0, not_found_count: Number(counts.not_found) || 0,
    found: found.slice(0, MAX_FOUND), note: notes.join(' ')
  };
}

const profile = { type: 'object', properties: { site: { type: 'string' }, url: { type: 'string' } } };
const resultOut = {
  type: 'object',
  properties: {
    search_id: { type: 'string' }, username: { type: 'string' }, state: { type: 'string' }, complete: { type: 'boolean' },
    checked: { type: 'integer' }, total: { type: 'integer' }, found_count: { type: 'integer' }, unverified_count: { type: 'integer' }, not_found_count: { type: 'integer' },
    found: { type: 'array', items: profile }, note: { type: 'string' }
  }
};

export default {
  id: 'sherlock',
  name: 'Sherlock',
  description: 'Check which websites have a profile under a username. Viora searches hundreds of sites and lists the profiles it finds.',
  longDescription: 'Sherlock looks for a username on hundreds of public websites and social networks and reports where a profile page exists. It runs as a separate service (sherlock-website) that Viora calls for you. Nothing to connect: it is always available in chat.',
  version: '1.0.0',
  icon: 'search',
  category: 'developer',
  availability: 'available',
  homepage: 'https://github.com/sherlock-project/sherlock',
  auth: { type: 'none' },
  keywords: /\b(?:sherlock|osint|digital footprint)\b|\b(?:find|search|look\s?up|check|where)\b[^.\n]{0,40}\b(?:user\s?names?|handles?)\b|\b(?:user\s?names?|handles?)\b[^.\n]{0,40}\b(?:social|accounts?|profiles?|sites?|platforms?|networks?)\b/i,
  permissions: [{ id: 'username.search', label: 'Search a username', description: 'Send the username you ask about to the Sherlock service to check public websites.', access: 'read' }],
  guide: `Sherlock (username search) rules:
- Use search_username only when the person asks where a username or handle is used. A search takes one to three minutes. If the result says complete is false, call get_search_results with the same search_id.
- Report how many profiles were found and list them with their links. Say that a match only means a profile page exists, not that it belongs to a particular person, and that unverified sites could not be checked.
- Do not use it to find, follow or harass a private individual. If the request looks like that, decline and say why. Searching your own username, a brand, or a public handle is fine.`,
  prepareInput: input => ({ ...input, ...(typeof input?.username === 'string' ? { username: input.username.trim().replace(/^@+/, '') } : {}), ...(typeof input?.search_id === 'string' ? { search_id: input.search_id.trim() } : {}) }),
  actions: [
    {
      id: 'search_username', title: 'Search a username', risk: 'read', live: true,
      description: 'Look for a username on hundreds of websites. Waits up to about 80 seconds, then returns the profiles found so far (check "complete").',
      input: { type: 'object', additionalProperties: false, required: ['username'], properties: { username: { type: 'string', pattern: USERNAME, maxLength: 39, description: 'The username to look up, without @' } } },
      output: resultOut,
      async execute(ctx, input) {
        const started = await call(ctx, '/api/search', { method: 'POST', body: { username: input.username }, timeoutMs: 70000 });
        if (!started?.id) throw new PluginError('provider_error', 'The username search service did not start the search.', 502);
        return follow(ctx, String(started.id));
      }
    },
    {
      id: 'get_search_results', title: 'Get username search results', risk: 'read', live: true,
      description: 'Continue a username search that was still running. Waits up to about 80 seconds for more results.',
      input: { type: 'object', additionalProperties: false, required: ['search_id'], properties: { search_id: { type: 'string', pattern: SEARCH_ID, description: 'The search_id returned by search_username' } } },
      output: resultOut,
      execute: (ctx, input) => follow(ctx, input.search_id)
    }
  ]
};
