import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');
const cleanServer = join(root, 'fixtures', 'clean-server', 'server.mjs');
const poisonedServer = join(root, 'fixtures', 'poisoned-server', 'server.mjs');

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 60_000 });
}

function setupDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-batch-'));
  const baselines = join(dir, '.tooldrift');
  const configPath = join(dir, 'agent.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        clean: { command: process.execPath, args: [cleanServer] },
        poisoned: { command: process.execPath, args: [poisonedServer] },
      },
    }),
  );
  return { dir, baselines, configPath };
}

test('snapshot-config writes a baseline per server; check-config then reports clean', () => {
  const { baselines, configPath } = setupDir();

  const snap = run(['snapshot-config', '--from-config', configPath, '--baselines', baselines]);
  assert.equal(snap.status, 0, snap.stderr);
  assert.match(snap.stdout, /clean: wrote/);
  assert.match(snap.stdout, /poisoned: wrote/);
  assert.ok(existsSync(join(baselines, 'clean.json')));
  assert.ok(existsSync(join(baselines, 'poisoned.json')));

  const check = run(['check-config', '--from-config', configPath, '--baselines', baselines]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /clean: CLEAN/);
  assert.match(check.stdout, /poisoned: CLEAN/);
});

test('check-config bootstraps missing baselines as NEW, then flags drift after a server changes', () => {
  const { baselines, configPath } = setupDir();

  const first = run(['check-config', '--from-config', configPath, '--baselines', baselines]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /NEW — baseline written/);

  // Roll the "clean" server's baseline back to the fixture baseline (identical
  // to what snapshot-config wrote) — instead, simulate drift by pointing the
  // clean entry at the poisoned server while keeping its baseline.
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  cfg.mcpServers.clean.args = [poisonedServer];
  writeFileSync(configPath, JSON.stringify(cfg));

  const drifted = run(['check-config', '--from-config', configPath, '--baselines', baselines]);
  assert.equal(drifted.status, 1, drifted.stderr);
  assert.match(drifted.stdout, /clean: UNSAFE-DRIFT/);
  assert.match(drifted.stdout, /poisoned: CLEAN/);
});

test('--require-baseline turns a missing baseline into exit 1', () => {
  const { baselines, configPath } = setupDir();
  const res = run(['check-config', '--from-config', configPath, '--baselines', baselines, '--require-baseline']);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /MISSING BASELINE/);
});

test('check-config --format json and sarif aggregate all servers', () => {
  const { baselines, configPath } = setupDir();
  assert.equal(run(['snapshot-config', '--from-config', configPath, '--baselines', baselines]).status, 0);

  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  cfg.mcpServers.clean.args = [poisonedServer];
  writeFileSync(configPath, JSON.stringify(cfg));

  const json = run(['check-config', '--from-config', configPath, '--baselines', baselines, '--format', 'json']);
  assert.equal(json.status, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.servers.length, 2);
  const clean = parsed.servers.find((s) => s.name === 'clean');
  assert.equal(clean.status, 'unsafe-drift');
  assert.ok(clean.findings.length > 0);
  assert.equal(clean.current.tools, 3);

  const sarifRes = run(['check-config', '--from-config', configPath, '--baselines', baselines, '--format', 'sarif']);
  assert.equal(sarifRes.status, 1);
  const sarif = JSON.parse(sarifRes.stdout);
  assert.equal(sarif.runs.length, 2);
  assert.ok(sarif.runs.some((r) => r.results.length > 0));
});

test('check-config journals by default; history renders it back', () => {
  const { baselines, configPath } = setupDir();
  assert.equal(run(['snapshot-config', '--from-config', configPath, '--baselines', baselines]).status, 0);
  assert.equal(run(['check-config', '--from-config', configPath, '--baselines', baselines]).status, 0);

  const journalPath = join(baselines, 'journal.jsonl');
  assert.ok(existsSync(journalPath), 'journal should exist after batch commands');

  const history = run(['history', '--journal', journalPath]);
  assert.equal(history.status, 0, history.stderr);
  assert.match(history.stdout, /clean/);
  assert.match(history.stdout, /baseline/);
  assert.match(history.stdout, /clean/);

  const json = run(['history', '--journal', journalPath, '--format', 'json', '--limit', '2']);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.entries.length, 2);
  assert.ok(parsed.entries.every((e) => e.command === 'check-config'));
});

test('check-config on a missing/unparseable agent config exits 2', () => {
  assert.equal(run(['check-config', '--from-config', '/nonexistent/agent.json']).status, 2);
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-batch-'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{"nope": true}');
  const res = run(['check-config', '--from-config', bad, '--baselines', join(dir, 'b')]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /error/);
});
