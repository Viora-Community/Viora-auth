// Face sign-in. The camera and the face model run in the browser; only a numeric face template (128 numbers) is
// sent here, never a picture. A template can be computed from a photo, so a face alone never signs anyone in:
// the browser must also hold the random device key handed out when face sign-in was set up on it.
import crypto from 'node:crypto';
import { withAccountLock } from './recovery.js';
import { verifyPassword } from './password.js';

export const MAX_FACE_DEVICES = 5;
export const FACE_SAMPLES = 3;
export const MATCH_DISTANCE = 0.45; // face-api's usual cut-off is 0.6; stricter here because this unlocks an account
export const MAX_FAILS = 5;
export const LOCK_MS = 15 * 60e3;
const RECENT_SIGN_IN_MS = 10 * 60e3;

export const faceDistance = (a, b) => Math.sqrt(a.reduce((sum, v, i) => sum + (v - b[i]) ** 2, 0));
const template = v => Array.isArray(v) && v.length === 128 && v.every(n => Number.isFinite(n) && Math.abs(n) <= 2) && v.some(n => n !== 0) ? v : null;
const hash = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const cleanName = v => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';
const publicView = d => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt || null });

/* Templates are biometric data, so they are encrypted before they reach storage. */
function vault(secret) {
  const key = crypto.createHash('sha256').update('viora-face:' + secret).digest();
  return {
    seal(value) {
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    open(text) {
      try {
        const raw = Buffer.from(String(text), 'base64'), decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString());
      } catch { return null; }
    }
  };
}

export function createFaceService(deps) {
  const { site, secret, b2Ready, getJson, putJson, userKey, userOf, isAdmin, readBody, json, audit, sign, tooMany, limited, clientKey, forgetAuthCache } = deps;
  const box = vault(secret);
  let origin = null;
  try { origin = new URL(site).origin; } catch { /* SITE_URL missing: no origin to compare with */ }

  async function confirmIdentity(res, user, record, password) {
    if (record.passwordHash) {
      if (tooMany('face:' + user.email)) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' }), false;
      if (typeof password !== 'string' || !await verifyPassword(password, record.passwordHash)) return json(res, 403, { error: 'Incorrect password.' }), false;
      return true;
    }
    if (Date.now() - (user.at || 0) <= RECENT_SIGN_IN_MS) return true;
    return json(res, 403, { code: 'reauth_required', error: 'For your security, sign out, sign in again, then retry within 10 minutes.' }), false;
  }

  async function manage(req, res, path) {
    const user = await userOf(req);
    if (!user) return json(res, 401, { error: 'Please sign in again.' });
    if (user.pwAdmin) return json(res, 403, { error: 'Sign in to your own account to do this.' });
    if (!b2Ready()) return json(res, 503, { error: 'Account storage is not configured.' });
    let body = {};
    if (req.method === 'POST') { try { body = await readBody(req, 32768); } catch { return json(res, 400, { error: 'Invalid request.' }); } }
    const key = userKey(user.email);
    return await withAccountLock(key, async () => {
      const record = await getJson(key);
      if (!record || record.status === 'suspended' || (record.sessionVersion || 0) !== (user.sv || 0) || (record.accountId || null) !== (user.accountId || null)) return json(res, 401, { error: 'Please sign in again.' });
      const list = Array.isArray(record.face) ? record.face : [];
      const view = next => ({ devices: next.map(publicView), needsPassword: !!record.passwordHash });

      if (req.method === 'GET') return json(res, 200, view(list));

      if (path === '/remove') {
        if (!list.some(d => d.id === body.id)) return json(res, 404, { error: 'That device was not found.' });
        if (!await confirmIdentity(res, user, record, body.password)) return;
        const next = list.filter(d => d.id !== body.id);
        const { face: _old, ...rest } = record;
        await putJson(key, next.length ? { ...rest, face: next } : rest);
        await audit(user.email, 'face_removed', user.email, 'success');
        return json(res, 200, view(next));
      }

      // Setting up a device.
      if (isAdmin(user.email, record)) return json(res, 403, { error: 'Face sign-in is not available for administrator accounts. Use a passkey instead.' });
      if (!record.accountId) return json(res, 409, { error: 'Sign out, sign in again, then set up face sign-in.' });
      if (body.consent !== true) return json(res, 400, { error: 'Agree to Viora storing your face template first.' });
      const samples = Array.isArray(body.samples) && body.samples.length === FACE_SAMPLES && body.samples.every(template) ? body.samples : null;
      if (!samples) return json(res, 400, { error: 'The face scan was incomplete. Please try again.' });
      if (samples.some(a => samples.some(b => faceDistance(a, b) > MATCH_DISTANCE))) return json(res, 400, { error: 'The scans did not look alike. Face the camera in good light and try again.' });
      const others = list.filter(d => d.id !== body.replace); // setting up the same browser again replaces its entry
      if (others.length >= MAX_FACE_DEVICES) return json(res, 409, { error: `You can set up face sign-in on up to ${MAX_FACE_DEVICES} devices. Remove one first.` });
      if (!await confirmIdentity(res, user, record, body.password)) return;
      const deviceKey = crypto.randomBytes(32).toString('base64url');
      const device = { id: crypto.randomUUID(), keyHash: hash(deviceKey), template: box.seal(samples), name: cleanName(body.name) || `Device ${others.length + 1}`, createdAt: new Date().toISOString(), fails: 0 };
      const next = [...others, device];
      await putJson(key, { ...record, face: next });
      await audit(user.email, 'face_added', user.email, 'success');
      return json(res, 200, { ...view(next), deviceId: device.id, deviceKey });
    });
  }

  async function signIn(req, res) {
    const from = req.headers.origin;
    if (origin && from && from !== origin) return json(res, 403, { error: 'Sign in from the Viora website.' });
    if (limited('face:' + clientKey(req))) return json(res, 429, { error: 'Too many attempts. Try again in a minute.' });
    if (!b2Ready()) return json(res, 503, { error: 'Account storage is not available.' });
    let body; try { body = await readBody(req, 16384); } catch { return json(res, 400, { error: 'Invalid request.' }); }
    const email = String(body.email || '').trim().toLowerCase(), probe = template(body.sample);
    const refuse = () => json(res, 401, { code: 'face_not_set_up', error: 'Face sign-in is not set up on this device. Sign in another way, then set it up in Settings > Security.' });
    if (!email || email.length > 254 || !probe || typeof body.deviceKey !== 'string') return json(res, 400, { error: 'The face scan was incomplete. Please try again.' });
    const key = userKey(email);
    return await withAccountLock(key, async () => {
      const record = await getJson(key);
      const wanted = hash(body.deviceKey);
      const device = record?.face?.find(d => d.keyHash === wanted);
      if (!device || !record.accountId || isAdmin(email, record)) return refuse();
      if (await getJson(`deleted/${hash(email)}.json`)) return refuse();
      const save = patch => putJson(key, { ...record, ...patch.record, face: record.face.map(d => d === device ? { ...d, ...patch.device } : d) });
      if (device.lockedUntil > Date.now()) return json(res, 429, { error: 'Face sign-in is paused on this device after several misses. Try again in 15 minutes, or sign in another way.' });
      const enrolled = box.open(device.template);
      if (!enrolled) return refuse();
      if (Math.min(...enrolled.map(s => faceDistance(s, probe))) > MATCH_DISTANCE) {
        const fails = (device.fails || 0) + 1, locked = fails >= MAX_FAILS;
        await save({ device: locked ? { fails: 0, lockedUntil: Date.now() + LOCK_MS } : { fails } });
        await audit(email, 'login_face', email, 'denied');
        return json(res, 401, { error: 'Your face did not match. Try again in better light.' });
      }
      if (record.status === 'suspended') { await audit(email, 'login_face', email, 'denied', { reason: 'suspended' }); return json(res, 403, { error: 'This account is currently unavailable. Contact Viora support for help.' }); }
      const stamp = new Date().toISOString();
      await save({ record: { lastLoginAt: stamp, logins: (record.logins || 0) + 1 }, device: { fails: 0, lockedUntil: 0, lastUsedAt: stamp } });
      forgetAuthCache(email);
      await audit(email, 'login_face', email, 'success');
      const name = record.name || '', picture = record.picture || '';
      const token = sign({ email, name, picture, accountId: record.accountId, sv: record.sessionVersion || 0, at: Date.now(), exp: Date.now() + 30 * 864e5 });
      return json(res, 200, { token, email, name, picture, provider: record.provider === 'password' ? 'password' : 'google' });
    });
  }

  /** Returns true when the request was a face sign-in route (and has been answered). */
  return async function handle(req, res, u) {
    const account = /^\/api\/account\/face(|\/remove)$/.exec(u.pathname);
    const auth = u.pathname === '/api/auth/face';
    if (!(account && (req.method === 'POST' || (req.method === 'GET' && !account[1]))) && !(auth && req.method === 'POST')) return false;
    try { await (account ? manage(req, res, account[1]) : signIn(req, res)); }
    catch (e) { console.error('face sign-in request failed:', e?.message || e); if (!res.headersSent) json(res, 502, { error: 'Could not reach account storage. Please try again.' }); }
    return true;
  };
}
