/* Planner reminders on phones and tablets (Web Push), so they arrive even when Planner is closed.
   Everything lives in one private storage record that is read once and written only when something changes.
   The signing keys are created on first use, so there is nothing to set up on the server. */
import crypto from 'node:crypto';
import webpush from 'web-push';

const KEY = 'push/planner.json';
const LATE_MS = 6 * 3600e3;   // a reminder older than this (server was down) is dropped instead of arriving hours late
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const idFor = email => crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

export function cleanSubscription(input) {
  try {
    const url = new URL(input.endpoint), { p256dh, auth } = input.keys;
    if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.test(url.hostname) || url.href.length > 1000) return null;
    if (![p256dh, auth].every(value => typeof value === 'string' && /^[\w+/=-]{10,200}$/.test(value))) return null;
    return { endpoint: url.href, keys: { p256dh, auth } };
  } catch { return null; }
}
const remindersOf = tasks => (tasks || [])
  .filter(task => task.reminderAt && task.status !== 'completed' && !task.archived && Date.parse(task.reminderAt) > Date.now() - LATE_MS)
  .map(task => ({ id: task.id, title: String(task.title).slice(0, 180), at: task.reminderAt }));

export function createPlannerPush({ getJson, putJson, subject = 'https://viora-website.onrender.com', send = (...args) => webpush.sendNotification(...args), log = console.warn }) {
  let loading = null, queue = Promise.resolve(), timer = null;
  // A failed read is not cached and never overwrites the stored record.
  const load = () => loading ||= (async () => {
    let data = await getJson(KEY);
    if (!data?.vapid) { data = { vapid: webpush.generateVAPIDKeys(), accounts: {} }; await putJson(KEY, data); }
    return data;
  })().catch(error => { loading = null; throw error; });
  const change = edit => {
    const run = queue.then(async () => {
      const data = await load(), next = structuredClone(data);
      const result = await edit(next);
      if (JSON.stringify(next) !== JSON.stringify(data)) { await putJson(KEY, next); loading = Promise.resolve(next); }
      return result;
    });
    queue = run.catch(() => {});
    return run;
  };
  async function deliver(data, subs, payload) {
    const gone = []; let sent = 0;
    await Promise.all(subs.map(async sub => {
      try {
        await send(sub, JSON.stringify(payload), { vapidDetails: { subject, ...data.vapid }, TTL: payload.ttl || 6 * 3600, urgency: 'high', timeout: 10000 });
        sent++;
      } catch (error) {
        if (error?.statusCode === 404 || error?.statusCode === 410) gone.push(sub.endpoint);
        else log('[push] delivery failed:', error?.statusCode || error?.message || error);
      }
    }));
    return { sent, gone };
  }
  const drop = (account, endpoints) => { account.subs = account.subs.filter(sub => !endpoints.includes(sub.endpoint)); };

  return {
    publicKey: async () => (await load()).vapid.publicKey,
    subscribe(email, sub, tasks) {
      return change(data => {
        const id = idFor(email);
        // A device belongs to whoever signed in on it last.
        for (const [other, account] of Object.entries(data.accounts)) { if (other === id) continue; drop(account, [sub.endpoint]); if (!account.subs.length) delete data.accounts[other]; }
        const account = data.accounts[id] ||= { subs: [], reminders: [], sent: [] };
        const index = account.subs.findIndex(item => item.endpoint === sub.endpoint);   // replaced in place, so reopening Planner writes nothing
        if (index >= 0) account.subs[index] = sub; else account.subs = [...account.subs, sub].slice(-8);
        account.reminders = remindersOf(tasks);
      });
    },
    unsubscribe(email, endpoint) {
      return change(data => { const id = idFor(email), account = data.accounts[id]; if (!account) return; drop(account, [endpoint]); if (!account.subs.length) delete data.accounts[id]; });
    },
    /* Called after every Planner save. Does nothing (and writes nothing) for accounts without notifications. */
    sync(email, tasks) {
      return change(data => {
        const account = data.accounts[idFor(email)]; if (!account) return;
        account.reminders = remindersOf(tasks);
        const live = new Set(account.reminders.map(item => item.id + '|' + item.at));
        account.sent = account.sent.filter(key => live.has(key));
      });
    },
    remove(email) { return change(data => { delete data.accounts[idFor(email)]; }); },
    /* One-off notification to every device of an account, such as a Community message. Returns how many were reached. */
    async notify(email, payload) {
      const data = await load(), account = data.accounts[idFor(email)];
      if (!account?.subs.length) return 0;
      const { sent, gone } = await deliver(data, account.subs, payload);
      if (gone.length) await change(next => { const item = next.accounts[idFor(email)]; if (item) drop(item, gone); });
      return sent;
    },
    async has(email) { return !!(await load()).accounts[idFor(email)]?.subs.length; },
    async test(email) {
      const data = await load(), account = data.accounts[idFor(email)];
      if (!account?.subs.length) return 0;
      const { sent, gone } = await deliver(data, account.subs, { title: 'Viora Planner', body: 'Notifications are on for this device.', tag: 'viora-planner-test', url: 'planner.html' });
      if (gone.length) await change(next => { const item = next.accounts[idFor(email)]; if (item) drop(item, gone); });
      return sent;
    },
    tick(now = Date.now()) {
      return change(async data => {
        for (const account of Object.values(data.accounts)) {
          for (const item of account.reminders) {
            const at = Date.parse(item.at), key = item.id + '|' + item.at;
            if (!(at <= now) || now - at > LATE_MS || account.sent.includes(key) || !account.subs.length) continue;
            const { sent, gone } = await deliver(data, account.subs, { title: 'Viora Planner reminder', body: item.title, tag: 'viora_planner_reminder_' + item.id + '_' + item.at, url: 'planner.html' });
            drop(account, gone);
            if (sent) account.sent.push(key);   // otherwise try again on the next tick
          }
        }
      });
    },
    start(intervalMs = 30000) {
      if (timer) return;
      const run = () => this.tick().catch(error => log('[push] reminder check failed:', error?.message || error));
      timer = setInterval(run, intervalMs); timer.unref?.();
    }
  };
}
