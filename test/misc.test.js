import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { completionsFor } from '../src/completions.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 30_000 });
}

test('completions: bash/zsh/fish scripts contain commands and flags', () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const script = completionsFor(shell);
    assert.match(script, /tooldrift/);
    assert.match(script, /check-config/);
    assert.match(script, /--require-signature|-l require-signature/);
  }
  assert.throws(() => completionsFor('powershell'), /unsupported shell/);
  const res = run(['completions', 'bash']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /complete -F _tooldrift/);
  assert.equal(run(['completions', 'tcsh']).status, 2);
});

test('doctor: healthy setup exits 0; corrupt baseline exits 1 with FAIL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-doctor-'));
  const baselines = join(dir, '.tooldrift');
  const baselinePath = join(baselines, 'svc.json');
  const snap = run(['snapshot', '--out', baselinePath, '--', process.execPath, join(root, 'fixtures/clean-server/server.mjs')]);
  assert.equal(snap.status, 0, snap.stderr);

  const ok = run(['doctor', '--baselines', baselines]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /\[ok\]\s+node/);
  assert.match(ok.stdout, /baselines: 1 valid/);

  writeFileSync(baselinePath, '{"broken": true}');
  const bad = run(['doctor', '--baselines', baselines]);
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stdout, /\[FAIL\] baselines/);
});

test('--help lists watch, keygen, sign, verify, doctor, completions', () => {
  const res = run(['--help']);
  assert.equal(res.status, 0);
  for (const cmd of ['watch', 'keygen', 'sign', 'verify', 'verify-log', 'doctor', 'completions']) {
    assert.match(res.stdout, new RegExp(cmd));
  }
});
