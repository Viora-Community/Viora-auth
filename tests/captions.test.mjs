import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createCaptionService, wavSeconds } from '../captions.js';

function wav(seconds) {
  const data = Math.round(seconds * 32000), b = Buffer.alloc(44 + data);
  b.write('RIFF', 0); b.writeUInt32LE(36 + data, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(data, 40);
  return b;
}
function setup({ transcribe = async () => ({ text: 'hello' }), pay = true } = {}) {
  const service = createCaptionService({ voice: { isEnabled: () => ({ enabled: true }), transcribe } });
  const charges = [];
  const send = async (body, job = 'job-12345') => {
    const req = new PassThrough(); req.headers = {}; req.end(body);
    let reply;
    const json = (res, status, data) => { reply = { status, data }; };
    await service.handle(req, { setHeader() {}, once() {} }, new URL('http://x/api/captions?job=' + job), {
      json, user: { email: 'a@b.co' },
      charge: async id => { charges.push(id); if (!pay) json(null, 402, { code: 'out_of_credits' }); return pay; }
    });
    return reply;
  };
  return { send, charges };
}

test('reads the length of a 16 kHz mono WAV and rejects other bytes', () => {
  assert.equal(wavSeconds(wav(2)), 2);
  assert.equal(wavSeconds(Buffer.alloc(100)), 0);
});

test('charges once per started minute of audio, not once per piece', async () => {
  const { send, charges } = setup();
  for (let i = 0; i < 4; i++) assert.equal((await send(wav(25))).status, 200);
  assert.equal(charges.length, 2);
});

test('a failed piece is not counted, and no credits means no transcription', async () => {
  let fail = true, calls = 0;
  const a = setup({ transcribe: async () => { calls++; if (fail) throw new Error('down'); return { text: 'ok' }; } });
  assert.equal((await a.send(wav(5))).status, 500);
  fail = false;
  await a.send(wav(5));
  assert.equal(a.charges.length, 2); // the first charge was refunded by the failed response, so it is made again
  const b = setup({ pay: false, transcribe: async () => { calls = -1; } });
  assert.equal((await b.send(wav(5))).status, 402);
  assert.notEqual(calls, -1);
});
