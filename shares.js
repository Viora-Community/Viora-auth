/* Read-only links to a copy of one chat. Only the message text is stored: no attachments, account email or name.
   shares/<id>.json is the public copy; shares-by/<digest>.json lists one person's links so they can turn them off
   and so account deletion can find them. */
import crypto from 'node:crypto';

const ID = /^[A-Za-z0-9_-]{22}$/;
export const MAX_SHARES = 20;
const MAX_MESSAGES = 100, MAX_TOTAL = 200000;
export const shareKey = id => `shares/${id}.json`;
export const shareIndexKey = email => `shares-by/${crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex')}.json`;

export class ShareError extends Error { constructor(status, message) { super(message); this.status = status; } }

export function cleanShare(body) {
  const list = Array.isArray(body?.messages) ? body.messages : [];
  const messages = list.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map(m => ({ role: m.role, content: m.content }));
  if (!messages.length) throw new ShareError(400, 'There is nothing to share yet.');
  if (messages.length > MAX_MESSAGES || messages.reduce((n, m) => n + m.content.length, 0) > MAX_TOTAL) throw new ShareError(413, 'This chat is too long to share.');
  const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Shared chat';
  return { title, messages };
}

export function createShareService({ getJson, putJson, deleteObject, lock, now = () => new Date().toISOString() }) {
  const index = async email => (await getJson(shareIndexKey(email)))?.shares || [];
  return {
    list: index,
    create(email, body) {
      const share = cleanShare(body);
      return lock('share:' + email, async () => {
        const shares = await index(email);
        if (shares.length >= MAX_SHARES) throw new ShareError(409, `You already have ${MAX_SHARES} shared links. Turn one off first.`);
        const id = crypto.randomBytes(16).toString('base64url'), createdAt = now();
        // The list is written first: a link must never exist that its owner cannot see.
        await putJson(shareIndexKey(email), { shares: [{ id, title: share.title, createdAt }, ...shares] });
        await putJson(shareKey(id), { ...share, createdAt });
        return { id };
      });
    },
    revoke(email, id) {
      return lock('share:' + email, async () => {
        const shares = await index(email);
        if (!ID.test(id) || !shares.some(s => s.id === id)) throw new ShareError(404, 'That link was not found.');
        await deleteObject(shareKey(id));
        await putJson(shareIndexKey(email), { shares: shares.filter(s => s.id !== id) });
      });
    },
    async read(id) {
      const share = ID.test(id) ? await getJson(shareKey(id)) : null;
      if (!share) throw new ShareError(404, 'This link is turned off or does not exist.');
      return share;
    },
  };
}
