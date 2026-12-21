/* Web Push for Viora: lets phones, iPads and computers get a notification when Viora is closed.
   Each signed-in person can register several devices. A device registration is the browser's push endpoint plus its
   encryption keys; it holds no message content. Sending uses the VAPID keys in the environment:
     VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY   (create a pair with: npx web-push generate-vapid-keys)
     VAPID_SUBJECT                          (optional, a mailto: or https: contact; defaults to SITE_URL)
   Without the keys push stays switched off and nothing else changes. */

const MAX_DEVICES = 8;
const text = (value, max) => String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max);

export function createPushService({ read, write, withLock, webpush, env = process.env, keyOf = id => 'community/push/' + id + '.json', log = () => {} }) {
  const publicKey = () => text(env.VAPID_PUBLIC_KEY, 200);
  const configured = () => !!(publicKey() && text(env.VAPID_PRIVATE_KEY, 200));
  let ready = false;
  function setup() {
    if (ready || !configured()) return configured();
    const subject = text(env.VAPID_SUBJECT, 200) || text(env.SITE_URL, 200) || 'mailto:admin@viora.invalid';
    webpush.setVapidDetails(/^(mailto:|https:)/.test(subject) ? subject : 'mailto:admin@viora.invalid', publicKey(), text(env.VAPID_PRIVATE_KEY, 200));
    ready = true; return true;
  }

  /** Accepts the object a browser gives from PushSubscription.toJSON(). Returns the cleaned record, or null. */
  function clean(sub, userAgent = '') {
    if (!sub || typeof sub !== 'object') return null;
    const endpoint = text(sub.endpoint, 1000), p256dh = text(sub.keys?.p256dh, 200), auth = text(sub.keys?.auth, 100);
    let url; try { url = new URL(endpoint); } catch { return null; }
    if (url.protocol !== 'https:' || !p256dh || !auth || !/^[A-Za-z0-9_-]+=*$/.test(p256dh) || !/^[A-Za-z0-9_-]+=*$/.test(auth)) return null;
    return { endpoint, keys: { p256dh, auth }, ua: text(userAgent, 160), at: new Date().toISOString() };
  }

  async function subscribe(userId, sub, userAgent) {
    const record = clean(sub, userAgent);
    if (!record) return { ok: false, error: 'That device registration is not valid.' };
    return withLock(keyOf(userId), async () => {
      const doc = await read(keyOf(userId), { devices: [] }, 4000);
      const others = (doc.devices || []).filter(d => d.endpoint !== record.endpoint);
      doc.devices = [record, ...others].slice(0, MAX_DEVICES);
      await write(keyOf(userId), doc, 4000);
      return { ok: true, devices: doc.devices.length };
    });
  }

  async function unsubscribe(userId, endpoint) {
    const target = text(endpoint, 1000);
    return withLock(keyOf(userId), async () => {
      const doc = await read(keyOf(userId), { devices: [] }, 4000);
      const kept = (doc.devices || []).filter(d => d.endpoint !== target);
      if (kept.length !== (doc.devices || []).length) await write(keyOf(userId), { devices: kept }, 4000);
      return { ok: true, devices: kept.length };
    });
  }

  /** Sends to every registered device of one person. Never throws; dead registrations (404/410) are removed. */
  async function send(userId, { title, body, url = 'app.html', tag = 'viora' }) {
    if (!setup()) return { sent: 0 };
    let doc; try { doc = await read(keyOf(userId), { devices: [] }, 4000); } catch { return { sent: 0 }; }
    const devices = doc.devices || [];
    if (!devices.length) return { sent: 0 };
    const payload = JSON.stringify({ title: text(title, 80) || 'Viora', body: text(body, 140), url: text(url, 300) || 'app.html', tag: text(tag, 60) || 'viora' });
    const dead = new Set(); let sent = 0;
    await Promise.all(devices.map(async device => {
      try { await webpush.sendNotification({ endpoint: device.endpoint, keys: device.keys }, payload, { TTL: 3600, urgency: 'normal', timeout: 8000 }); sent++; }
      catch (error) { if (error?.statusCode === 404 || error?.statusCode === 410) dead.add(device.endpoint); else log('[push] send failed', error?.statusCode || error?.code || 'error'); }
    }));
    if (dead.size) await withLock(keyOf(userId), async () => {
      const fresh = await read(keyOf(userId), { devices: [] }, 4000);
      await write(keyOf(userId), { devices: (fresh.devices || []).filter(d => !dead.has(d.endpoint)) }, 4000);
    }).catch(() => {});
    return { sent };
  }

  return { configured, publicKey, subscribe, unsubscribe, send, clean };
}
