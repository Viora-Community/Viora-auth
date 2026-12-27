// Headlines for the daily briefing. One copy is shared by everyone and refreshed every 30 minutes, so it costs no credits.
import { HEADLINE_FEEDS, parseNews } from './suggestions.js';

export const BRIEFING_TTL_MS = 30 * 60e3;
const SECTIONS = { top: 'Top stories', technology: 'Technology', science: 'Science', business: 'Business', sports: 'Sports' };

export function createBriefingService({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let cache = null, inflight = null;
  async function build() {
    const feeds = HEADLINE_FEEDS.filter(f => SECTIONS[f.name]);
    const sections = await Promise.all(feeds.map(async feed => {
      try {
        const res = await fetchImpl(feed.url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VioraSearch/1.0)' } });
        if (!res.ok) return null;
        const items = parseNews((await res.text()).slice(0, 800000)).slice(0, 4);
        return items.length ? { title: SECTIONS[feed.name], items } : null;
      } catch { return null; }
    }));
    const found = sections.filter(Boolean);
    if (found.length) cache = { generatedAt: now(), sections: found };
    return cache || { generatedAt: now(), sections: [] }; // an older copy beats an empty page
  }
  return {
    async get() {
      if (cache && now() - cache.generatedAt < BRIEFING_TTL_MS) return cache;
      return (inflight ||= build().finally(() => { inflight = null; }));
    }
  };
}
