import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendJournal, makeJournalEntry, readJournal } from '../src/journal.js';
import { appendChainedEntries, computeChainedEntries, GENESIS_HASH, readLogEntries, verifyChain } from '../src/transparency.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');
const cleanServer = join(root, 'fixtures', 'clean-server', 'server.mjs');
const poisonedServer = join(root, 'fixtures', 'poisoned-server', 'server.mjs');

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 30_000 });
}

test('chain: genesis link, sequential prevHash, self-hashes verify', () => {
  const entries = computeChainedEntries([
    { kind: 'sign', subject: 'a.json', surfaceHash: 'aa' },
    { kind: 'sign', subject: 'b.json', surfaceHash: 'bb' },
    { kind: 'accept', subject: 'a.json', surfaceHash: 'aa' },
  ]);
  assert.equal(entries[0].prevHash, GENESIS_HASH);
  assert.equal(entries[1].prevHash, entries[0].hash);
  assert.equal(entries[2].prevHash, entries[1].hash);
  const result = verifyChain(entries);
  assert.equal(result.ok, true);
  assert.equal(result.checked, 3);
});

test('chain verification catches modification, deletion, and reordering', () => {
  const base = computeChainedEntries([
    { kind: 'sign', subject: 'a.json', n: 1 },
    { kind: 'sign', subject: 'b.json', n: 2 },
    { kind: 'sign', subject: 'c.json', n: 3 },
  ]);

  const modified = structuredClone(base);
  modified[1].subject = 'evil.json';
  assert.equal(verifyChain(modified).ok, false);

  const deleted = [base[0], base[2]];
  const delResult = verifyChain(deleted);
  assert.equal(delResult.ok, false);
  assert.ok(delResult.failures.some((f) => f.reason.includes('prevHash')));

  const reordered = [base[1], base[0], base[2]];
  assert.equal(verifyChain(reordered).ok, false);

  const forged = structuredClone(base);
  forged[0].hash = 'f'.repeat(64);
  assert.equal(verifyChain(forged).ok, false);
});

test('appendChainedEntries continues the chain across appends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-transp-'));
  const path = join(dir, 'log.jsonl');
  const first = await appendChainedEntries(path, [{ kind: 'sign', subject: 'a' }]);
  const second = await appendChainedEntries(path, [{ kind: 'sign', subject: 'b' }]);
  assert.equal(second[0].prevHash, first[0].hash);
  const entries = await readLogEntries(path);
  assert.equal(verifyChain(entries).ok, true);
  assert.equal(entries.length, 2);
});

test('journal entries are chain-linked on append and verify with verifyChain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-transp-journal-'));
  const path = join(dir, 'journal.jsonl');
  const snap = { surfaceHash: 'a'.repeat(64), contentHash: 'b'.repeat(64) };
  await appendJournal(path, makeJournalEntry({ command: 'check', server: 's', before: snap, after: snap, verdict: 'clean', total: 0 }));
  await appendJournal(path, makeJournalEntry({ command: 'check', server: 's', before: snap, after: snap, verdict: 'drift', total: 2 }));

  const entries = await readJournal(path);
  assert.equal(entries[0].prevHash, GENESIS_HASH);
  assert.equal(typeof entries[0].hash, 'string');
  assert.equal(entries[1].prevHash, entries[0].hash);
  assert.equal(verifyChain(entries).ok, true);
});

test('CLI: sign appends to the transparency log; verify-log detects tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-transp-cli-'));
  const keysDir = join(dir, 'keys');
  assert.equal(run(['keygen', '--out-dir', keysDir]).status, 0);

  const baseline = join(dir, 'baseline.json');
  assert.equal(run(['snapshot', '--out', baseline, '--', process.execPath, cleanServer]).status, 0);

  assert.equal(run(['sign', '--baseline', baseline, '--key', join(keysDir, 'tooldrift.key')]).status, 0);
  assert.equal(run(['sign', '--baseline', baseline, '--key', join(keysDir, 'tooldrift.key')]).status, 0);

  const logPath = join(dir, 'transparency.jsonl');
  const ok = run(['verify-log', '--log', logPath]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /valid: 2 entries/);

  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(entries.every((e) => e.kind === 'sign' && e.fingerprint));
  assert.equal(entries[1].prevHash, entries[0].hash);

  // verify --log also works (combined mode with a baseline signature).
  const combined = run([
    'verify', '--baseline', baseline,
    '--public-key', join(keysDir, 'tooldrift.pub'),
    '--log', logPath,
  ]);
  assert.equal(combined.status, 0, combined.stderr);

  // Tamper: rewrite history.
  entries[0].fingerprint = '0'.repeat(64);
  writeFileSync(logPath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const bad = run(['verify-log', '--log', logPath]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /INVALID/);
});

test('CLI: accept --sign-key appends an accept entry to the log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-transp-accept-'));
  const keysDir = join(dir, 'keys');
  assert.equal(run(['keygen', '--out-dir', keysDir]).status, 0);

  const baseline = join(dir, 'baseline.json');
  const current = join(dir, 'current.json');
  assert.equal(run(['snapshot', '--out', baseline, '--', process.execPath, cleanServer]).status, 0);
  assert.equal(run(['snapshot', '--out', current, '--', process.execPath, poisonedServer]).status, 0);

  const accepted = run([
    'accept', '--baseline', baseline, '--from', current,
    '--sign-key', join(keysDir, 'tooldrift.key'),
    '--note', 'reviewed update',
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);

  const logPath = join(dir, 'transparency.jsonl');
  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'accept');
  assert.equal(entries[0].note, 'reviewed update');
  assert.ok(entries[0].fingerprint);
  assert.equal(run(['verify-log', '--log', logPath]).status, 0);
});
