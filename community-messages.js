/* Viora Community message database.

   Text messages used to live in Backblaze B2 JSON objects. They now live here, in the Viora Auth server's
   own SQLite database (built into Node, so there is no new package and no paid service). B2 is still used
   for community files (icons, banners, attachments served through /media).

   The server is the authoritative source of message history:
   - every message has a server sequence number, so devices can ask for "everything after N" without gaps;
   - every retry is idempotent: the browser supplies a message id, and a repeated insert returns the first copy;
   - delivery and read receipts are stored per recipient, so a sender sees Sent, Delivered and Read;
   - the message body is encrypted at rest with AES-256-GCM when a secret is configured.

   `file: ':memory:'` keeps a test or a preview instance entirely in RAM. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_CHANGES_PAGE = 500;
const BUSY_MS = 5000;

const clean = (value, max = 500) => String(value ?? '').trim().slice(0, max);
const iso = ms => new Date(ms).toISOString();
const asNumber = value => (typeof value === 'bigint' ? Number(value) : Number(value) || 0);

function makeCipher(secret) {
  if (!secret) return { seal: value => value, open: value => value };
  const key = crypto.createHash('sha256').update('viora-community-messages\0' + String(secret)).digest();
  return {
    seal(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
      return 'enc1:' + iv.toString('base64url') + ':' + cipher.getAuthTag().toString('base64url') + ':' + body.toString('base64url');
    },
    open(value) {
      const text = String(value);
      if (!text.startsWith('enc1:')) return text;
      const [, ivText, tagText, bodyText] = text.split(':');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivText, 'base64url'));
      decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]).toString('utf8');
    }
  };
}

export class MessageStoreError extends Error {
  constructor(message) { super(message); this.name = 'MessageStoreError'; }
}

export function createMessageStore({ file = ':memory:', secret = '', now = () => Date.now() } = {}) {
  const where = file || ':memory:';
  if (where !== ':memory:') {
    const dir = path.dirname(path.resolve(where));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(where);
  const cipher = makeCipher(secret);
  try { db.exec('PRAGMA busy_timeout = ' + BUSY_MS); } catch {}
  if (where !== ':memory:') {
    try { db.exec('PRAGMA journal_mode = WAL'); } catch {}
    try { fs.chmodSync(where, 0o600); } catch {}
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      body TEXT NOT NULL,
      author_id TEXT NOT NULL DEFAULT '',
      private_to TEXT NOT NULL DEFAULT '',
      prompt_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      UNIQUE(scope_type, scope_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS messages_scope ON messages(scope_type, scope_id, created_at, seq);
    CREATE TABLE IF NOT EXISTS changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS changes_seq ON changes(seq);
    CREATE INDEX IF NOT EXISTS changes_scope ON changes(scope_type, scope_id, seq);
    CREATE TABLE IF NOT EXISTS receipts (
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      delivered_at TEXT,
      read_at TEXT,
      PRIMARY KEY(scope_type, scope_id, message_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS receipts_message ON receipts(scope_type, scope_id, message_id);
    CREATE INDEX IF NOT EXISTS receipts_user ON receipts(user_id, scope_type, scope_id);
    CREATE TABLE IF NOT EXISTS reads (
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY(scope_type, scope_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS scope_members (
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      profile TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY(scope_type, scope_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS scope_members_user ON scope_members(user_id, scope_type, scope_id);
    CREATE TABLE IF NOT EXISTS scope_deletes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scope_deletes_user ON scope_deletes(user_id, scope_type, scope_id);
  `);

  /* Older databases created before private AI messages were indexed get the two columns added in place. */
  const columns = db.prepare('PRAGMA table_info(messages)').all().map(row => row.name);
  if (!columns.includes('private_to')) db.exec("ALTER TABLE messages ADD COLUMN private_to TEXT NOT NULL DEFAULT ''");
  if (!columns.includes('prompt_by')) db.exec("ALTER TABLE messages ADD COLUMN prompt_by TEXT NOT NULL DEFAULT ''");

  const statements = {
    find: db.prepare('SELECT * FROM messages WHERE scope_type = ? AND scope_id = ? AND message_id = ?'),
    insert: db.prepare(`INSERT INTO messages (scope_type, scope_id, message_id, body, author_id, private_to, prompt_by, created_at, updated_at, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    update: db.prepare('UPDATE messages SET body = ?, author_id = ?, private_to = ?, prompt_by = ?, created_at = ?, updated_at = ?, deleted = ? WHERE scope_type = ? AND scope_id = ? AND message_id = ?'),
    change: db.prepare('INSERT INTO changes (scope_type, scope_id, message_id, kind, at) VALUES (?, ?, ?, ?, ?)'),
    receipt: db.prepare('INSERT OR IGNORE INTO receipts (scope_type, scope_id, message_id, user_id) VALUES (?, ?, ?, ?)'),
    receiptGet: db.prepare('SELECT * FROM receipts WHERE scope_type = ? AND scope_id = ? AND message_id = ? AND user_id = ?'),
    receiptsFor: db.prepare('SELECT * FROM receipts WHERE scope_type = ? AND scope_id = ? AND message_id = ?'),
    markDelivered: db.prepare('UPDATE receipts SET delivered_at = ? WHERE scope_type = ? AND scope_id = ? AND message_id = ? AND user_id = ? AND delivered_at IS NULL'),
    markRead: db.prepare('UPDATE receipts SET delivered_at = COALESCE(delivered_at, ?), read_at = COALESCE(read_at, ?) WHERE scope_type = ? AND scope_id = ? AND message_id = ? AND user_id = ?'),
    readStamp: db.prepare('INSERT INTO reads (scope_type, scope_id, user_id, read_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope_type, scope_id, user_id) DO UPDATE SET read_at = excluded.read_at'),
    scopeMember: db.prepare('INSERT INTO scope_members (scope_type, scope_id, user_id, profile) VALUES (?, ?, ?, ?) ON CONFLICT(scope_type, scope_id, user_id) DO UPDATE SET profile = excluded.profile'),
    scopeMembers: db.prepare('SELECT user_id, profile FROM scope_members WHERE scope_type = ? AND scope_id = ?'),
    scopesFor: db.prepare('SELECT scope_type, scope_id FROM scope_members WHERE user_id = ?'),
    removeMember: db.prepare('DELETE FROM scope_members WHERE scope_type = ? AND scope_id = ? AND user_id = ?'),
    pending: db.prepare(`SELECT m.* FROM receipts r JOIN messages m
      ON m.scope_type = r.scope_type AND m.scope_id = r.scope_id AND m.message_id = r.message_id
      WHERE r.user_id = ? AND r.delivered_at IS NULL AND m.deleted = 0
      ORDER BY m.created_at ASC, m.seq ASC LIMIT ?`),
    receiptsAny: db.prepare('SELECT scope_type, scope_id FROM receipts WHERE message_id = ? AND user_id = ? AND delivered_at IS NULL'),
    scopeDelete: db.prepare('INSERT INTO scope_deletes (scope_type, scope_id, user_id, at) VALUES (?, ?, ?, ?)'),
    scopeDeletesFor: db.prepare('SELECT scope_type, scope_id, MAX(at) AS at FROM scope_deletes WHERE user_id = ? GROUP BY scope_type, scope_id ORDER BY MAX(seq) ASC')
  };

  /* Several rows change together in these operations; a crash must not leave half a message or half a deletion. */
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  function recordScopeDeletes(scopeType, scopeId, memberIds) {
    const ids = new Set((Array.isArray(memberIds) ? memberIds : []).map(String).filter(Boolean));
    if (!ids.size) return;
    const at = iso(now());
    for (const id of ids) statements.scopeDelete.run(scopeType, scopeId, id, at);
  }

  const toMessage = row => {
    if (!row) return null;
    let parsed;
    try { parsed = JSON.parse(cipher.open(row.body)); } catch { return null; }
    return { ...parsed, seq: asNumber(row.seq) };
  };
  const change = (scopeType, scopeId, messageId, kind) =>
    asNumber(statements.change.run(scopeType, scopeId, messageId, kind, iso(now())).lastInsertRowid);

  /** Store a message once. A repeated id returns the copy already stored, so retries never duplicate. */
  function insert(scopeType, scopeId, message, recipients = []) {
    return transaction(() => {
      const existing = statements.find.get(scopeType, scopeId, String(message.id));
      if (existing) return { message: toMessage(existing), duplicate: true, seq: asNumber(existing.seq) };
      const createdAt = Number.isFinite(Date.parse(message.createdAt)) ? new Date(Date.parse(message.createdAt)).toISOString() : iso(now());
      const stored = { ...message, createdAt, scopeType, scopeId };
      const info = statements.insert.run(scopeType, scopeId, String(stored.id), cipher.seal(JSON.stringify(stored)), String(stored.author?.id || ''), String(stored.privateTo || ''), String(stored.promptBy || ''), createdAt, iso(now()), stored.deleted ? 1 : 0);
      const seq = asNumber(info.lastInsertRowid);
      for (const id of recipients) if (id && id !== stored.author?.id) statements.receipt.run(scopeType, scopeId, String(stored.id), String(id));
      change(scopeType, scopeId, String(stored.id), 'message');
      return { message: { ...stored, seq }, duplicate: false, seq };
    });
  }

  function get(scopeType, scopeId, messageId) {
    return toMessage(statements.find.get(scopeType, scopeId, String(messageId)));
  }

  /** Save an edited or deleted message. The caller has already checked who may change it. */
  function save(scopeType, scopeId, message) {
    return transaction(() => {
      const current = statements.find.get(scopeType, scopeId, String(message.id));
      if (!current) throw new MessageStoreError('Message not found.');
      const createdAt = Number.isFinite(Date.parse(message.createdAt)) ? new Date(Date.parse(message.createdAt)).toISOString() : current.created_at;
      statements.update.run(cipher.seal(JSON.stringify(message)), String(message.author?.id || ''), String(message.privateTo || ''), String(message.promptBy || ''), createdAt, iso(now()), message.deleted ? 1 : 0,
        scopeType, scopeId, String(message.id));
      change(scopeType, scopeId, String(message.id), message.deleted ? 'delete' : 'update');
      return get(scopeType, scopeId, message.id);
    });
  }

  function visible(message, viewerId) {
    return !!message && (!message.privateTo || message.privateTo === viewerId);
  }

  function list(scopeType, scopeId, { limit = 50, before = '', viewerId = '' } = {}) {
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = db.prepare('SELECT * FROM messages WHERE scope_type = ? AND scope_id = ? ORDER BY created_at ASC, seq ASC').all(scopeType, scopeId);
    let messages = rows.map(toMessage).filter(m => m && !m.deleted && visible(m, viewerId));
    if (before) {
      const anchor = messages.find(m => m.id === before);
      if (anchor) {
        const at = Date.parse(anchor.createdAt), seq = asNumber(anchor.seq);
        messages = messages.filter(m => Date.parse(m.createdAt) < at || (Date.parse(m.createdAt) === at && asNumber(m.seq) < seq));
      }
    }
    const page = messages.slice(-max);
    return { messages: page, hasMore: messages.length > page.length };
  }

  function last(scopeType, scopeId, viewerId = '') {
    const rows = db.prepare('SELECT * FROM messages WHERE scope_type = ? AND scope_id = ? ORDER BY created_at DESC, seq DESC LIMIT 50').all(scopeType, scopeId);
    for (const row of rows) {
      const message = toMessage(row);
      if (message && !message.deleted && visible(message, viewerId)) return message;
    }
    return null;
  }

  function unreadCount(scopeType, scopeId, userId, readAt = '', viewerId = userId) {
    const rows = db.prepare('SELECT * FROM messages WHERE scope_type = ? AND scope_id = ? ORDER BY created_at ASC, seq ASC').all(scopeType, scopeId);
    return rows.map(toMessage).filter(m => m && !m.deleted && visible(m, viewerId) && m.author?.id !== userId && (!readAt || m.createdAt > readAt)).length;
  }

  function search(scopeType, scopeId, query, viewerId = '', limit = 40) {
    const needle = String(query || '').toLowerCase();
    if (!needle) return [];
    const rows = db.prepare('SELECT * FROM messages WHERE scope_type = ? AND scope_id = ? ORDER BY created_at DESC, seq DESC').all(scopeType, scopeId);
    const out = [];
    for (const row of rows) {
      const message = toMessage(row);
      if (!message || message.deleted || !visible(message, viewerId)) continue;
      if (String(message.content || '').toLowerCase().includes(needle)) out.push(message);
      if (out.length >= limit) break;
    }
    return out;
  }

  function setMembers(scopeType, scopeId, members = []) {
    const wanted = new Map();
    for (const member of members) {
      const id = String(typeof member === 'string' ? member : member?.id || '');
      if (!id) continue;
      wanted.set(id, JSON.stringify(typeof member === 'string' ? { id } : { id, name: clean(member.name, 80), avatar: clean(member.avatar, 600) }));
    }
    let changed = false;
    const before = statements.scopeMembers.all(scopeType, scopeId);
    if (before.length !== wanted.size) changed = true;
    for (const row of before) {
      if (!wanted.has(row.user_id)) { statements.removeMember.run(scopeType, scopeId, row.user_id); changed = true; }
      else if (row.profile !== wanted.get(row.user_id)) changed = true;
    }
    for (const [id, profile] of wanted) statements.scopeMember.run(scopeType, scopeId, id, profile);
    if (changed && wanted.size) change(scopeType, scopeId, '', 'members');
  }

  function members(scopeType, scopeId) {
    return statements.scopeMembers.all(scopeType, scopeId).map(row => {
      try { return { ...JSON.parse(row.profile || '{}'), id: row.user_id }; } catch { return { id: row.user_id }; }
    });
  }

  function scopesFor(userId) {
    return statements.scopesFor.all(String(userId)).map(row => ({ scopeType: row.scope_type, scopeId: row.scope_id }));
  }

  /** Messages waiting for this person, newest last. Used by the mailbox and by a reconnect. */
  function pendingFor(userId, limit = 20) {
    return statements.pending.all(String(userId), Math.max(1, Math.min(100, Number(limit) || 20))).map(toMessage).filter(Boolean);
  }

  /** Confirm one message by id without knowing its chat first. Returns the scopes whose sender status changed. */
  function markDeliveredAny(userId, messageId) {
    const rows = statements.receiptsAny.all(String(messageId), String(userId));
    const out = [];
    for (const row of rows) if (markDelivered(userId, row.scope_type, row.scope_id, messageId)) out.push({ scopeType: row.scope_type, scopeId: row.scope_id });
    return out;
  }

  function markDelivered(userId, scopeType, scopeId, messageId) {
    const at = iso(now());
    const info = statements.markDelivered.run(at, scopeType, scopeId, String(messageId), String(userId));
    if (asNumber(info.changes) < 1) return false;
    change(scopeType, scopeId, String(messageId), 'status');
    return true;
  }

  function statusOf(scopeType, scopeId, messageId) {
    const rows = statements.receiptsFor.all(scopeType, scopeId, String(messageId));
    const recipientCount = rows.length;
    const deliveredCount = rows.filter(r => r.delivered_at).length;
    const readCount = rows.filter(r => r.read_at).length;
    const status = recipientCount && readCount === recipientCount ? 'read'
      : recipientCount && deliveredCount === recipientCount ? 'delivered' : 'sent';
    return { status, recipientCount, deliveredCount, readCount };
  }

  function messageStatus(scopeType, scopeId, message, viewerId) {
    if (!message || message.author?.id !== viewerId || message.ai) return null;
    return statusOf(scopeType, scopeId, message.id);
  }

  /** Mark every message this user can see in a chat as delivered and read. Returns the messages whose sender status changed. */
  function markScopeRead(userId, scopeType, scopeId, viewerId = userId) {
    return transaction(() => {
      const at = iso(now());
      statements.readStamp.run(scopeType, scopeId, String(userId), at);
      /* Even when every receipt was already read, this change tells the person's other devices about the marker. */
      change(scopeType, scopeId, '', 'read');
      const rows = db.prepare('SELECT * FROM messages WHERE scope_type = ? AND scope_id = ? AND deleted = 0 ORDER BY created_at ASC, seq ASC').all(scopeType, scopeId);
      const changed = [];
      for (const row of rows) {
        const message = toMessage(row);
        if (!message || !visible(message, viewerId) || message.author?.id === userId) continue;
        const receipt = statements.receiptGet.get(scopeType, scopeId, message.id, String(userId));
        if (!receipt) continue;
        const info = statements.markRead.run(at, at, scopeType, scopeId, message.id, String(userId));
        if (asNumber(info.changes) > 0) {
          change(scopeType, scopeId, message.id, 'status');
          changed.push(message);
        }
      }
      return changed;
    });
  }

  /** Changes after a cursor, oldest first. The caller filters them to the scopes this account may see. */
  function changesSince(since = 0, limit = MAX_CHANGES_PAGE) {
    const wanted = Math.max(0, Math.floor(Number(since) || 0));
    const maxSeq = asNumber(db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM changes').get()?.seq);
    /* A restored or reset database has a lower sequence than an old device cursor. Start that device from the
       beginning instead of returning nothing forever; the client replaces its cursor when reset is true. */
    const reset = wanted > maxSeq;
    const from = reset ? 0 : wanted;
    const pageSize = Math.max(1, Math.min(MAX_CHANGES_PAGE, Number(limit) || MAX_CHANGES_PAGE));
    const rows = db.prepare('SELECT seq, scope_type, scope_id, message_id, kind FROM changes WHERE seq > ? ORDER BY seq ASC LIMIT ?').all(from, pageSize);
    return {
      changes: rows.map(row => ({ seq: asNumber(row.seq), scopeType: row.scope_type, scopeId: row.scope_id, messageId: row.message_id, kind: row.kind })),
      cursor: rows.length ? asNumber(rows[rows.length - 1].seq) : (reset ? maxSeq : from),
      hasMore: rows.length >= pageSize,
      reset
    };
  }

  function readAt(scopeType, scopeId, userId) {
    const row = db.prepare('SELECT read_at FROM reads WHERE scope_type = ? AND scope_id = ? AND user_id = ?').get(scopeType, scopeId, String(userId));
    return row?.read_at || '';
  }

  /** Tell the members of a deleted chat that their cached copy is no longer valid. */
  function markScopeDeleted(scopeType, scopeId, memberIds = null) {
    const ids = memberIds || statements.scopeMembers.all(scopeType, scopeId).map(row => row.user_id);
    recordScopeDeletes(scopeType, scopeId, ids);
  }
  function deletedScopesFor(userId) {
    return statements.scopeDeletesFor.all(String(userId)).map(row => ({ scopeType: row.scope_type, scopeId: row.scope_id, at: row.at }));
  }

  function deleteScope(scopeType, scopeId) {
    transaction(() => {
      markScopeDeleted(scopeType, scopeId);
      db.prepare('DELETE FROM receipts WHERE scope_type = ? AND scope_id = ?').run(scopeType, scopeId);
      db.prepare('DELETE FROM reads WHERE scope_type = ? AND scope_id = ?').run(scopeType, scopeId);
      db.prepare('DELETE FROM scope_members WHERE scope_type = ? AND scope_id = ?').run(scopeType, scopeId);
      db.prepare('DELETE FROM messages WHERE scope_type = ? AND scope_id = ?').run(scopeType, scopeId);
      db.prepare('DELETE FROM changes WHERE scope_type = ? AND scope_id = ?').run(scopeType, scopeId);
    });
  }

  function deleteUser(userId) {
    const id = String(userId);
    transaction(() => {
      /* Messages the person wrote, and private AI replies they asked for, belong to the account. */
      const owned = db.prepare('SELECT scope_type, scope_id, message_id FROM messages WHERE author_id = ? OR private_to = ? OR prompt_by = ?').all(id, id, id);
      for (const row of owned) {
        db.prepare('DELETE FROM receipts WHERE scope_type = ? AND scope_id = ? AND message_id = ?').run(row.scope_type, row.scope_id, row.message_id);
        db.prepare('DELETE FROM changes WHERE scope_type = ? AND scope_id = ? AND message_id = ?').run(row.scope_type, row.scope_id, row.message_id);
        db.prepare('DELETE FROM messages WHERE scope_type = ? AND scope_id = ? AND message_id = ?').run(row.scope_type, row.scope_id, row.message_id);
      }
      db.prepare('DELETE FROM receipts WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM reads WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM scope_members WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM scope_deletes WHERE user_id = ?').run(id);
    });
  }

  function close() { try { db.close(); } catch {} }

  return {
    insert, get, save, list, last, unreadCount, search, setMembers, members, scopesFor, pendingFor,
    markDelivered, markDeliveredAny, markScopeRead, statusOf, messageStatus, changesSince, readAt, deleteScope, markScopeDeleted, deletedScopesFor, deleteUser, close,
  };
}
