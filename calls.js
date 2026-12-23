/* Voice and video call rooms. Audio and video travel directly between browsers (WebRTC); this only keeps track of
   who is in a call and passes the small setup messages between them. Rooms live in memory: a restart ends calls. */
import crypto from 'node:crypto';

export const CALL_LIMIT = 6;      // every browser sends its media to every other one, so calls stay small
const STALE_AFTER = 45e3;         // a browser checks in every 15 seconds
const SIGNAL_MAX = 40e3;

const fail = (status, message) => Object.assign(new Error(message), { status });
const flags = media => ({ audio: !!media?.audio, video: !!media?.video, screen: !!media?.screen });

export function iceServersFrom(env = {}) {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const urls = String(env.TURN_URLS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (urls.length) list.push({ urls, username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' });
  return list;
}

export function createCallRooms({ emit, now = () => Date.now(), newId = () => crypto.randomUUID(), iceServers = iceServersFrom(), onRing = () => {}, onMissed = () => {} }) {
  const rooms = new Map(); // scope key -> room

  const view = room => ({
    room: room.id, scopeType: room.scope.type, communityId: room.scope.communityId || '', channelId: room.scope.channelId || '',
    users: room.scope.type === 'dm' ? room.scope.audience : [],
    peers: [...room.peers.values()].map(p => ({ peerId: p.peerId, user: p.user, media: p.media }))
  });
  const announce = room => emit(room.scope.audience, 'call', view(room));
  const byId = id => [...rooms.values()].find(room => room.id === id);

  function remove(room, peerId) {
    if (!room.peers.delete(peerId)) return;
    announce(room);
    if (room.peers.size) return;
    rooms.delete(room.scope.key);
    // A direct call that ended before anyone picked up or turned it down.
    if (room.ring && !room.answered) onMissed(room.ring);
  }
  function sweep() {
    for (const room of [...rooms.values()]) for (const peer of [...room.peers.values()]) if (now() - peer.seen > STALE_AFTER) remove(room, peer.peerId);
  }
  /* The caller must own the peer they speak for. */
  function own(me, body) {
    const room = byId(String(body?.room || '')), peer = room?.peers.get(String(body?.peerId || ''));
    if (!peer || peer.user.id !== me.id) throw fail(404, 'That call has ended.');
    return { room, peer };
  }

  return {
    sweep,
    join(me, scope, body) {
      sweep();
      let room = rooms.get(scope.key);
      const started = !room;
      if (!room) rooms.set(scope.key, room = { id: newId(), scope, peers: new Map() });
      room.scope = scope; // who may see the call is checked again on every join
      for (const peer of [...room.peers.values()]) if (peer.user.id === me.id) room.peers.delete(peer.peerId); // moved to this device
      if (room.peers.size >= CALL_LIMIT) throw fail(409, `This call is full (${CALL_LIMIT} people).`);
      const peerId = newId();
      const others = [...room.peers.values()].map(p => ({ peerId: p.peerId, user: p.user, media: p.media }));
      if (others.length) room.answered = true;
      room.peers.set(peerId, { peerId, user: { id: me.id, name: me.name, avatar: me.avatar || '' }, media: flags(body?.media), seen: now(), request: scope.request });
      announce(room);
      if (started && scope.type === 'dm') {
        const from = { id: me.id, name: me.name, avatar: me.avatar || '' }, video = !!body?.media?.video;
        const others = scope.audience.filter(id => id !== me.id);
        room.ring = { from, to: others[0], video };
        emit(others, 'call-ring', { ...view(room), from, video });
        onRing(room.ring); // reaches devices where Viora is closed
      }
      return { room: room.id, peerId, peers: others, iceServers };
    },
    signal(me, body) {
      const { room, peer } = own(me, body);
      const target = room.peers.get(String(body.to || ''));
      if (!target) throw fail(404, 'That person has left the call.');
      const data = {};
      if (body.data?.description) data.description = { type: String(body.data.description.type), sdp: String(body.data.description.sdp || '') };
      if (body.data?.candidate) data.candidate = body.data.candidate;
      if (!Object.keys(data).length || JSON.stringify(data).length > SIGNAL_MAX) throw fail(400, 'That call message is not valid.');
      emit([target.user.id], 'call-signal', { room: room.id, from: peer.peerId, to: target.peerId, data });
      return { ok: true };
    },
    /* Also reports who is in the call, so a browser that missed a live event still catches up. */
    async ping(me, body, stillAllowed) {
      const { room, peer } = own(me, body);
      const scope = await stillAllowed(peer.request);
      if (!scope) {
        room.scope = { ...room.scope, audience: room.scope.audience.filter(id => id !== me.id) }; // no more updates for them
        room.ring = null;
        remove(room, peer.peerId);
        throw fail(403, 'You can no longer be in this call.');
      }
      room.scope = scope; // the current list of people who may see this call
      peer.seen = now();
      const media = flags(body.media);
      if (JSON.stringify(media) !== JSON.stringify(peer.media)) { peer.media = media; announce(room); }
      sweep();
      return view(room);
    },
    leave(me, body) {
      try { const { room, peer } = own(me, body); remove(room, peer.peerId); } catch {}
      return { ok: true };
    },
    decline(me, body) {
      const room = byId(String(body?.room || ''));
      if (room && room.scope.type === 'dm' && room.scope.audience.includes(me.id)) {
        room.answered = true;
        emit(room.scope.audience.filter(id => id !== me.id), 'call-declined', { room: room.id });
      }
      return { ok: true };
    },
    /* Calls this person may join right now, for when the page is opened during one. */
    list(me) { sweep(); return [...rooms.values()].filter(room => room.scope.audience.includes(me.id)).map(view); }
  };
}
