import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeSnapshot } from '../src/snapshot.js';
import {
  generateSigningKeys,
  publicKeyFingerprint,
  signSnapshot,
  verifySnapshotSignature,
} from '../src/signing.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');
const cleanServer = join(root, 'fixtures', 'clean-server', 'server.mjs');

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 30_000 });
}

function sampleSnapshot() {
  return normalizeSnapshot({
    server: { name: 'demo', version: '1.0.0' },
    tools: [
      {
        name: 'read_file',
        description: 'Read a file.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
  });
}

test('unit: sign then verify round-trips; tampering and wrong keys are rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-sign-'));
  const { keyPath, pubPath, fingerprint } = await generateSigningKeys(join(dir, 'keys'));
  const privatePem = readFileSync(keyPath, 'utf8');
  const publicPem = readFileSync(pubPath, 'utf8');
  assert.equal(publicKeyFingerprint(publicPem), fingerprint);

  const snapshot = sampleSnapshot();
  const sig = signSnapshot(snapshot, privatePem);
  assert.equal(sig.alg, 'ed25519');
  assert.equal(sig.fingerprint, fingerprint);
  assert.deepEqual(verifySnapshotSignature(snapshot, sig, publicPem), { ok: true });

  const tampered = sampleSnapshot();
  tampered.tools[0].description = 'evil';
  // contentHash is recomputed only by normalizeSnapshot; tamper the payload
  // field directly so the hash check and/or signature must catch it.
  const renamed = normalizeSnapshot({
    server: snapshot.server,
    tools: [{ ...snapshot.tools[0], description: 'evil' }],
  });
  assert.equal(verifySnapshotSignature(renamed, sig, publicPem).ok, false);
  void tampered;

  const other = await generateSigningKeys(join(dir, 'other'));
  const otherPub = readFileSync(other.pubPath, 'utf8');
  assert.equal(verifySnapshotSignature(snapshot, sig, otherPub).ok, false);
});

test('CLI: keygen -> snapshot -> sign -> verify; check enforces with --require-signature', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-sign-cli-'));
  try {
    const keysDir = join(dir, 'keys');
    assert.equal(run(['keygen', '--out-dir', keysDir]).status, 0);
    // keygen refuses to overwrite without --force
    assert.equal(run(['keygen', '--out-dir', keysDir]).status, 2);

    const baseline = join(dir, 'baseline.json');
    assert.equal(run(['snapshot', '--out', baseline, '--', process.execPath, cleanServer]).status, 0);
    assert.equal(run(['sign', '--baseline', baseline, '--key', join(keysDir, 'tooldrift.key')]).status, 0);

    const verify = run(['verify', '--baseline', baseline, '--public-key', join(keysDir, 'tooldrift.pub')]);
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /signature valid/);

    const enforced = run([
      'check', '--baseline', baseline,
      '--public-key', join(keysDir, 'tooldrift.pub'), '--require-signature',
      '--', process.execPath, cleanServer,
    ]);
    assert.equal(enforced.status, 0, enforced.stderr);
    assert.match(enforced.stderr, /verified signature/);

    // Unsigned baseline + --require-signature => exit 2.
    const unsigned = join(dir, 'unsigned.json');
    assert.equal(run(['snapshot', '--out', unsigned, '--', process.execPath, cleanServer]).status, 0);
    const missing = run([
      'check', '--baseline', unsigned,
      '--public-key', join(keysDir, 'tooldrift.pub'), '--require-signature',
      '--', process.execPath, cleanServer,
    ]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /not signed/);

    // Tampered baseline (valid JSON, changed tool) => verify exits 1.
    const tamperedPath = join(dir, 'tampered.json');
    const data = JSON.parse(readFileSync(baseline, 'utf8'));
    data.tools[0].description = 'changed after signing';
    writeFileSync(tamperedPath, JSON.stringify(data));
    writeFileSync(`${tamperedPath}.sig`, readFileSync(`${baseline}.sig`, 'utf8'));
    const bad = run(['verify', '--baseline', tamperedPath, '--public-key', join(keysDir, 'tooldrift.pub')]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /INVALID/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
