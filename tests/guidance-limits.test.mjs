import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PROFILES } from '../intelligence.js';

const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');

test('website guidance is not cut at 8,000 characters', () => {
  assert.match(server, /context\.instructions\.slice\(0, MAX_GUIDANCE_CHARS\)/);
  assert.ok(Number(/MAX_GUIDANCE_CHARS = (\d+)/.exec(server)[1]) >= 16000);
});

test('minimal-edit Humanizer modes use a low temperature', () => {
  assert.match(server, /const temperature = rewrite \? modelConfig\.t : Math\.min\(modelConfig\.t, 0\.3\)/);
});

test('the Humanizer prompt puts the editing mode ahead of the rewriting rules', () => {
  const p = PROFILES.humanize;
  assert.ok(p.indexOf('EDITING MODE COMES FIRST') > -1 && p.indexOf('EDITING MODE COMES FIRST') < p.indexOf('HOW HUMAN WRITING SOUNDS'));
});
