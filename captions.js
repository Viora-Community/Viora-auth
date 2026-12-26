/* Viora Labs captions.

   POST /api/captions?job=<id>   one short mono 16-bit WAV piece of a video's audio (Bearer session token) -> { text }

   The website cuts the audio at pauses and sends the pieces in order, so each caption's timing comes from where its
   piece was cut. Speech-to-text is the same service Voice uses (NVIDIA first here). Credits: one voice-input charge
   for every started minute of audio in a job, measured from the WAV itself. Nothing is stored or logged. */
import { VoiceError, readAudioBody } from './transcribe.js';

export const MAX_PIECE_SECONDS = 30;
export const MAX_JOB_SECONDS = 30 * 60;
const MAX_PIECE_BYTES = 44 + MAX_PIECE_SECONDS * 16000 * 2;
const JOB_TTL_MS = 2 * 3600e3;

/* Length of a plain PCM WAV (44-byte header, mono, 16-bit, 16 kHz), or 0 if it is anything else. */
export function wavSeconds(b) {
  if (!b || b.length <= 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 16) !== 'WAVEfmt ' || b.toString('latin1', 36, 40) !== 'data') return 0;
  if (b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== 16000 || b.readUInt16LE(34) !== 16) return 0;
  return (b.length - 44) / 32000;
}

export function createCaptionService({ voice, now = Date.now, perMinute = 90 }) {
  const jobs = new Map(), hits = new Map(), busy = new Map();
  async function handle(req, res, url, { json, user, charge }) {
    const email = String(user?.email || user || 'anon'), t = now();
    const fail = (status, code, error) => json(res, status, { code, error });
    if (!voice.isEnabled().enabled) return fail(503, 'disabled', 'Captions are switched off right now.');
    const id = url.searchParams.get('job') || '';
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(id)) return fail(400, 'bad_request', 'That request could not be read.');
    const recent = (hits.get(email) || []).filter(x => t - x < 60e3); recent.push(t); hits.set(email, recent);
    if (recent.length > perMinute) return fail(429, 'rate_limited', 'Slow down a little, then try again.');
    if ((busy.get(email) || 0) >= 2) return fail(503, 'busy', 'Viora is busy captioning. Try again in a moment.');
    busy.set(email, (busy.get(email) || 0) + 1);
    try {
      let audio;
      try { audio = await readAudioBody(req, MAX_PIECE_BYTES); }
      catch (e) { return e instanceof VoiceError ? fail(e.status, e.code, 'That audio piece is too long.') : fail(400, 'bad_request', 'The upload was interrupted.'); }
      const seconds = wavSeconds(audio);
      if (!seconds) return fail(415, 'unsupported_format', 'Send 16 kHz mono 16-bit WAV audio.');
      for (const [k, j] of jobs) if (t - j.at > JOB_TTL_MS) jobs.delete(k);
      const key = email + ':' + id, job = jobs.get(key) || { seconds: 0, paid: 0, at: t };
      jobs.set(key, job); job.at = t;
      if (job.seconds + seconds > MAX_JOB_SECONDS) return fail(413, 'too_long', 'Captions are limited to 30 minutes of video.');
      // Reserve the time before any await, so two pieces in flight cannot both count as the same minute.
      job.seconds += seconds;
      const block = Math.ceil(job.seconds / 60), newBlock = block > job.paid, previous = job.paid;
      const undo = () => { job.seconds -= seconds; if (newBlock) job.paid = previous; };
      if (newBlock) {
        job.paid = block;
        const ok = await charge(`cap-${id}-${block}-${t.toString(36)}`);
        if (!ok) { undo(); return; } // charge() has already answered
      }
      try {
        const out = await voice.transcribe(audio, { provider: 'nvidia', language: '' });
        res.setHeader('Cache-Control', 'no-store');
        return json(res, 200, { text: out.text });
      } catch (e) {
        undo(); // a failed response status refunds the charge
        return e instanceof VoiceError ? fail(e.status, e.code, e.message) : fail(500, 'server_error', 'Captioning failed. Try again.');
      }
    } finally {
      const n = (busy.get(email) || 1) - 1; n ? busy.set(email, n) : busy.delete(email);
    }
  }
  return { handle };
}
