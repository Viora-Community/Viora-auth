/* Keeps Viora awake while nobody is using it. Every 3 minutes the server visits its own public address
   (so Render does not spin it down) and sends the Flash model a one-word message (so the model stays warm).
   Nothing is stored: no chat, account, credits or points are involved, and the reply is thrown away. */
export const KEEP_AWAKE_MS = 3 * 60e3;

export function startKeepAwake({ env = process.env, apiUrl, model, fetch: send = fetch, intervalMs = KEEP_AWAKE_MS, log = console.warn } = {}) {
  const self = String(env.KEEP_AWAKE_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (!self || String(env.KEEP_AWAKE || '').toLowerCase() === 'off') return null;
  const key = env.NVIDIA_FLASH_KEY || env.NVIDIA_API_KEY;
  const failing = new Set();
  async function attempt(what, url, options) {
    try {
      const res = await send(url, { ...options, signal: AbortSignal.timeout(60e3) });
      await res.arrayBuffer();
      if (!res.ok) throw new Error('HTTP ' + res.status);
      failing.delete(what);
    } catch (e) {
      if (!failing.has(what)) log('Keep-awake: ' + what + ' failed (' + (e?.message || e) + ')'); // once per outage, not every 3 minutes
      failing.add(what);
    }
  }
  const tick = () => Promise.all([
    attempt('self visit', self + '/'),
    key && apiUrl && model && attempt('AI message', apiUrl + '/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
    }),
  ]);
  const timer = setInterval(tick, intervalMs); timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
