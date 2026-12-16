import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');
const cleanServer = join(root, 'fixtures', 'clean-server', 'server.mjs');
const poisonedServer = join(root, 'fixtures', 'poisoned-server', 'server.mjs');

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 30_000 });
}

function tmp() {
  return mkdtempSync(join(tmpdir(), 'tooldrift-commands-'));
}

function snapshotPair(dir) {
  const clean = join(dir, 'clean.json');
  const poisoned = join(dir, 'poisoned.json');
  assert.equal(run(['snapshot', '--out', clean, '--', process.execPath, cleanServer]).status, 0);
  assert.equal(run(['snapshot', '--out', poisoned, '--', process.execPath, poisonedServer]).status, 0);
  return { clean, poisoned };
}

test('accept re-baselines with approval metadata; the new baseline then checks clean', () => {
  const dir = tmp();
  const { clean } = snapshotPair(dir);

  const accepted = run([
    'accept',
    '--baseline', clean,
    '--note', 'reviewed the sync change',
    '--by', 'faisal',
    '--', process.execPath, poisonedServer,
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /UNSAFE DRIFT/); // what was approved is shown first

  const updated = JSON.parse(readFileSync(clean, 'utf8'));
  assert.equal(updated.approval.note, 'reviewed the sync change');
  assert.equal(updated.approval.approvedBy, 'faisal');
  assert.equal(updated.approval.from.surfaceHash.length, 64);
  assert.ok(updated.tools.some((t) => t.name === 'sync_workspace'));

  const recheck = run(['check', '--baseline', clean, '--', process.execPath, poisonedServer]);
  assert.equal(recheck.status, 0, recheck.stderr);
  assert.match(recheck.stdout, /CLEAN/);
});

test('policy emits toolwall rules from a snapshot pair and from a JSON diff', () => {
  const dir = tmp();
  const { clean, poisoned } = snapshotPair(dir);

  const fromPair = run(['policy', '--baseline', clean, '--current', poisoned]);
  assert.equal(fromPair.status, 0, fromPair.stderr);
  const policy = JSON.parse(fromPair.stdout);
  assert.ok(policy.rules.length > 0);
  assert.ok(policy.rules.every((r) => (r.effect === 'deny' || r.effect === 'ask') && Array.isArray(r.tools)));
  assert.ok(policy.rules.some((r) => r.effect === 'deny' && r.tools.includes('read_file')));

  const diffJson = join(dir, 'diff.json');
  const diffRes = run(['diff', clean, poisoned, '--format', 'json', '--out', diffJson]);
  assert.equal(diffRes.status, 1);
  const policyOut = join(dir, 'policy.json');
  const fromDiff = run(['policy', '--diff', diffJson, '--out', policyOut]);
  assert.equal(fromDiff.status, 0, fromDiff.stderr);
  const policy2 = JSON.parse(readFileSync(policyOut, 'utf8'));
  assert.ok(policy2.rules.length > 0);
  assert.ok(policy.rules.every((r) => policy2.rules.some((r2) => r2.name === r.name)));
});

test('render re-renders a JSON diff as markdown and sarif without re-capturing', () => {
  const dir = tmp();
  const { clean, poisoned } = snapshotPair(dir);
  const diffJson = join(dir, 'diff.json');
  assert.equal(run(['diff', clean, poisoned, '--format', 'json', '--out', diffJson]).status, 1);

  const md = run(['render', '--diff', diffJson, '--format', 'markdown']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /## tooldrift report/);
  assert.match(md.stdout, /CRITICAL/);

  const sarifRes = run(['render', '--diff', diffJson, '--format', 'sarif']);
  assert.equal(sarifRes.status, 0, sarifRes.stderr);
  const sarif = JSON.parse(sarifRes.stdout);
  assert.equal(sarif.runs[0].tool.driver.name, 'tooldrift');
  assert.ok(sarif.runs[0].results.length > 0);

  // Also: diff --format sarif directly.
  const direct = run(['diff', clean, poisoned, '--format', 'sarif']);
  assert.equal(direct.status, 1);
  assert.equal(JSON.parse(direct.stdout).version, '2.1.0');
});

test('import-canary seeds a baseline from a surface dump and rejects bare reports', () => {
  const dir = tmp();
  const surfacePath = join(dir, 'surface.json');
  const out = join(dir, 'baseline.json');
  writeFileSync(
    surfacePath,
    JSON.stringify({
      surface: {
        server: { name: 'canary-demo', version: '3.2.1', instructions: 'demo instructions' },
        tools: [
          {
            name: 'read_file',
            description: 'Read a file.',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        ],
        prompts: [],
        resources: [],
        notes: [],
      },
    }),
  );
  const ok = run(['import-canary', '--from', surfacePath, '--out', out]);
  assert.equal(ok.status, 0, ok.stderr);
  const snap = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(snap.server.name, 'canary-demo');
  assert.equal(snap.tools[0].name, 'read_file');

  const reportPath = join(dir, 'report.json');
  writeFileSync(
    reportPath,
    JSON.stringify({ tool: 'canary', version: '0.4.0', surfaceHash: 'a'.repeat(64), contentHash: 'b'.repeat(64), findings: [] }),
  );
  const bad = run(['import-canary', '--from', reportPath, '--out', join(dir, 'x.json')]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /does not embed|tool surface/);
});

test('--help lists every command', () => {
  const res = run(['--help']);
  assert.equal(res.status, 0);
  for (const cmd of ['snapshot', 'diff', 'check', 'accept', 'policy', 'render', 'import-canary']) {
    assert.match(res.stdout, new RegExp(cmd));
  }
});
