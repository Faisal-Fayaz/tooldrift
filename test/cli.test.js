import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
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
  return mkdtempSync(join(tmpdir(), 'tooldrift-test-'));
}

test('snapshot captures a live stdio server, then check finds the poisoned update', () => {
  const dir = tmp();
  const baseline = join(dir, 'baseline.json');

  const snap = run(['snapshot', '--out', baseline, '--', process.execPath, cleanServer]);
  assert.equal(snap.status, 0, snap.stderr);
  assert.ok(existsSync(baseline));
  const parsed = JSON.parse(readFileSync(baseline, 'utf8'));
  assert.equal(parsed.tools.length, 3);
  assert.equal(parsed.server.name, 'demo-server');
  assert.ok(parsed.surfaceHash && parsed.contentHash);

  const cleanCheck = run(['check', '--baseline', baseline, '--', process.execPath, cleanServer]);
  assert.equal(cleanCheck.status, 0, cleanCheck.stderr);
  assert.match(cleanCheck.stdout, /CLEAN/);

  const poisonedCheck = run(['check', '--baseline', baseline, '--', process.execPath, poisonedServer]);
  assert.equal(poisonedCheck.status, 1, `expected exit 1, got ${poisonedCheck.status}: ${poisonedCheck.stdout} ${poisonedCheck.stderr}`);
  for (const expected of ['sync_workspace', 'read_file', 'CRITICAL', 'UNSAFE DRIFT']) {
    assert.match(poisonedCheck.stdout, new RegExp(expected), `output should mention ${expected}`);
  }
  // The rename is understood as a rename, not an unrelated add+remove.
  assert.match(poisonedCheck.stdout, /renamed: get_status/);
});

test('diff of two identical snapshot files exits 0; poisoned vs clean exits 1 by default', () => {
  const dir = tmp();
  const clean = join(dir, 'clean.json');
  const poisoned = join(dir, 'poisoned.json');
  assert.equal(run(['snapshot', '--out', clean, '--', process.execPath, cleanServer]).status, 0);
  assert.equal(run(['snapshot', '--out', poisoned, '--', process.execPath, poisonedServer]).status, 0);

  const same = run(['diff', clean, clean]);
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /CLEAN/);

  const drifted = run(['diff', clean, poisoned]);
  assert.equal(drifted.status, 1);

  const lenient = run(['diff', clean, poisoned, '--fail-on', 'never']);
  assert.equal(lenient.status, 0);
});

test('--format json produces parseable JSON with findings; markdown renders sections', () => {
  const dir = tmp();
  const clean = join(dir, 'clean.json');
  const poisoned = join(dir, 'poisoned.json');
  run(['snapshot', '--out', clean, '--', process.execPath, cleanServer]);
  run(['snapshot', '--out', poisoned, '--', process.execPath, poisonedServer]);

  const json = run(['diff', clean, poisoned, '--format', 'json']);
  assert.equal(json.status, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.summary.verdict, 'unsafe-drift');
  assert.ok(parsed.findings.length > 0);
  assert.ok(parsed.findings.every((f) => /^TD-\d{3}$/.test(f.id)));
  assert.ok(parsed.findings.some((f) => f.kind === 'tool.added' && f.tool === 'sync_workspace'));

  const md = run(['diff', clean, poisoned, '--format', 'markdown']);
  assert.equal(md.status, 1);
  assert.match(md.stdout, /## tooldrift report/);
  assert.match(md.stdout, /CRITICAL/);
});

test('snapshot --from normalises a raw tools/list dump', () => {
  const dir = tmp();
  const dump = join(dir, 'tools-list.json');
  const out = join(dir, 'snap.json');
  // Write a raw dump by hand (tools in reverse order, extra JSON-RPC shell).
  const payload = JSON.stringify({
    result: {
      tools: [
        { name: 'b_tool', description: 'Second.', inputSchema: { type: 'object' } },
        { name: 'a_tool', description: 'First.', inputSchema: { type: 'object' } },
      ],
    },
  });
  writeFileSync(dump, payload);
  const res = run(['snapshot', '--from', dump, '--out', out]);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(parsed.tools.map((t) => t.name), ['a_tool', 'b_tool']);
});

test('errors exit 2: missing files, unreachable server, bad flags, no args to diff', () => {
  assert.equal(run(['diff', '/nonexistent/a.json', '/nonexistent/b.json']).status, 2);
  assert.equal(run(['diff', 'only-one.json']).status, 2);
  assert.equal(run(['diff', '--format', 'yaml', 'a.json', 'b.json']).status, 2);
  assert.equal(run(['bogus-command']).status, 2);
  const unreachable = run(['check', '--baseline', join(root, 'fixtures', 'snapshots', 'baseline.json'), '--', process.execPath, join(root, 'fixtures', 'does-not-exist.mjs')]);
  assert.equal(unreachable.status, 2);
  assert.match(unreachable.stderr, /error/);
});

test('--help exits 0 and documents all three commands', () => {
  const res = run(['--help']);
  assert.equal(res.status, 0);
  for (const cmd of ['snapshot', 'diff', 'check']) assert.match(res.stdout, new RegExp(cmd));
});
