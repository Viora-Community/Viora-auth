/* Video transcripts for linked YouTube videos (POST /api/video), from Supadata (https://docs.supadata.ai/get-transcript).
   The key stays on the server (SUPADATA_API_KEY). Only existing captions are requested (mode=native, 1 credit);
   AI transcription is billed per minute and is never asked for. Every lookup costs money, so results are cached in
   memory and both a site-wide and a per-person daily limit apply. */

const MAX_CHARS = 14000; // the chat route keeps 20,000 characters per message; leave room for the question
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

/** The 11-character id of the canonical YouTube link the website sends, or ''. */
export function youtubeId(input) {
  try {
    const u = new URL(String(input || ''));
    if (u.protocol !== 'https:' || !['youtube.com', 'www.youtube.com'].includes(u.hostname) || u.pathname !== '/watch') return '';
    const id = u.searchParams.get('v') || '';
    return YT_ID.test(id) ? id : '';
  } catch { return ''; }
}

export function clipTranscript(text) {
  const clean = String(text || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_CHARS) return clean;
  const note = ' [Transcript cut off here: the video is longer than what Viora can read.]';
  return clean.slice(0, MAX_CHARS - note.length) + note;
}

export function createTranscriptService({ env = process.env, fetchImpl = (...a) => globalThis.fetch(...a), now = Date.now, log = () => {}, pollMs = 1500, deadlineMs = 35000 } = {}) {
  const cache = new Map(), users = new Map();
  let day = '', used = 0;
  const limit = (value, fallback) => value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : fallback;
  const siteCap = limit(env.TRANSCRIPT_DAILY_LIMIT, 50), userCap = limit(env.TRANSCRIPT_USER_DAILY_LIMIT, 10);
  const base = String(env.SUPADATA_API_URL || 'https://api.supadata.ai/v1').replace(/\/$/, '');
  const key = () => String(env.SUPADATA_API_KEY || '').trim();

  async function lookup(id) {
    const signal = AbortSignal.timeout(deadlineMs);
    const get = url => fetchImpl(url, { headers: { 'x-api-key': key() }, signal });
    let r = await get(base + '/transcript?text=true&mode=native&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    let data = await r.json().catch(() => ({}));
    if (r.status === 202 && data.jobId) { // long videos are prepared in the background
      const job = base + '/transcript/' + encodeURIComponent(data.jobId);
      do {
        await new Promise(resolve => setTimeout(resolve, pollMs));
        signal.throwIfAborted();
        r = await get(job); data = await r.json().catch(() => ({}));
      } while (r.status === 200 && (data.status === 'queued' || data.status === 'active'));
      if (data.status === 'failed') throw new Error('transcript job failed');
      if (data.result) data = data.result;
    }
    if (r.status === 206 || r.status === 404) return ''; // no captions, or private / removed
    if (r.status !== 200) throw new Error('transcript provider answered ' + r.status);
    return clipTranscript(data.content);
  }

  return {
    ready: () => !!key(),
    /** { state: 'ready' | 'none' | 'limit' | 'unavailable', transcript? } */
    async get(id, who) {
      if (!key()) return { state: 'unavailable' };
      const hit = cache.get(id);
      if (hit && hit.until > now()) return hit.transcript ? { state: 'ready', transcript: hit.transcript } : { state: 'none' };
      const today = new Date(now()).toISOString().slice(0, 10);
      if (today !== day) { day = today; used = 0; users.clear(); }
      if (used >= siteCap || (users.get(who) || 0) >= userCap) return { state: 'limit' };
      used++; users.set(who, (users.get(who) || 0) + 1);
      try {
        const transcript = await lookup(id);
        cache.set(id, { transcript, until: now() + 60 * 60 * 1000 });
        if (cache.size > 100) cache.delete(cache.keys().next().value);
        return transcript ? { state: 'ready', transcript } : { state: 'none' };
      } catch (error) {
        log('[transcripts] lookup failed:', error?.message || error);
        return { state: 'unavailable' };
      }
    },
  };
}
