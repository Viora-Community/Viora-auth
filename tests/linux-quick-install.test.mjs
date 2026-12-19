/* The Linux Engine one-command installer: its address logic, and that it stays honest about what it checked. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const DEPLOY = new URL('../linux-engine/deploy/', import.meta.url);
const SCRIPT = new URL('quick-install.sh', DEPLOY).pathname;
const read = name => readFile(new URL(name, DEPLOY), 'utf8');
const domainFor = ip => spawnSync('bash', [SCRIPT, '--domain-for', ip], { encoding: 'utf8' });

test('the installer is valid bash', () => {
  const result = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('a public IPv4 address becomes a hostname that resolves back to it', () => {
  for (const [ip, name] of [['203.0.113.7', '203-0-113-7.sslip.io'], ['8.8.8.8', '8-8-8-8.sslip.io'], ['172.32.0.1', '172-32-0-1.sslip.io']]) {
    const r = domainFor(ip);
    assert.equal(r.status, 0, ip);
    assert.equal(r.stdout.trim(), name);
  }
});

test('private, loopback, link-local, carrier-grade NAT and metadata addresses are refused', () => {
  for (const ip of ['10.0.0.5', '192.168.1.9', '172.16.0.1', '172.31.255.255', '100.64.1.1', '100.127.0.1', '169.254.169.254', '127.0.0.1', '0.0.0.0', '224.0.0.1'])
    assert.notEqual(domainFor(ip).status, 0, ip + ' must be refused');
  for (const bad of ['999.1.1.1', 'abc', '', '1.2.3', '1.2.3.4.5', '1.2.3.4; rm -rf /'])
    assert.notEqual(domainFor(bad).status, 0, JSON.stringify(bad) + ' must be refused');
});

test('the install only calls itself ready after the host checks pass, and prints the secret only then', async () => {
  const script = await read('quick-install.sh');
  assert.match(script, /verify-host\.sh" \|\| VERIFY_OK=0/);
  assert.match(script, /if \[ "\$VERIFY_OK" != 1 \]; then[\s\S]*?exit 1\nfi/);
  const beforeReady = script.slice(0, script.indexOf('All checks passed. The Linux Engine is ready'));
  const stdoutSecret = beforeReady.split('\n').filter(line => /\$SECRET/.test(line) && !/>\s*"\$OUT"/.test(line) && !/umask 077/.test(line));
  assert.deepEqual(stdoutSecret.filter(line => !/^SECRET=/.test(line.trim())), [], 'the secret must not be echoed before the checks pass');
  assert.match(script, /umask 077/, 'the saved settings file is private to root');
});

test('it only runs on Ubuntu 24.04 as root, and the domain it writes is validated', async () => {
  const script = await read('quick-install.sh');
  assert.match(script, /VERSION_ID:-\}" = "24\.04"/);
  assert.match(script, /id -u\)" = 0/);
  assert.match(script, /ENGINE_DOMAIN.*does not look like a domain name/);
});

test('cloud-init and the guide point at the installer and name both Render settings', async () => {
  assert.match(await read('cloud-init.yaml'), /^#cloud-config/);
  assert.match(await read('cloud-init.yaml'), /linux-engine\/deploy\/quick-install\.sh/);
  const guide = await readFile(new URL('../linux-engine/GETTING-STARTED.md', import.meta.url), 'utf8');
  for (const word of ['LINUX_ENGINE_URL', 'LINUX_ENGINE_SECRET', 'quick-install.sh', 'cloud-init.yaml']) assert.match(guide, new RegExp(word), word);
  assert.doesNotMatch(guide, /LINUX_ENGINE_SECRET=[A-Za-z0-9]{20,}/, 'no real secret in the guide');
});
