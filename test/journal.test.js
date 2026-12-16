import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendJournal, makeJournalEntry, readJournal, renderHistoryText } from '../src/journal.js';

test('journal round-trip: append creates dirs, entries read back in order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-journal-'));
  const path = join(dir, 'nested', 'journal.jsonl');
  const e1 = makeJournalEntry({
    command: 'check',
    server: 'demo',
    before: { surfaceHash: 'a'.repeat(64), contentHash: 'b'.repeat(64) },
    after: { surfaceHash: 'c'.repeat(64), contentHash: 'd'.repeat(64) },
    verdict: 'unsafe-drift',
    findingsBySeverity: { critical: 2, high: 1, medium: 0, low: 0, info: 0 },
    total: 3,
  });
  await appendJournal(path, e1);
  await appendJournal(path, [makeJournalEntry({ command: 'snapshot-config', server: 'demo', before: null, after: { surfaceHash: 'c'.repeat(64) }, verdict: 'baseline', total: 0 })]);

  const entries = await readJournal(path);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].verdict, 'unsafe-drift');
  assert.equal(entries[0].findings.critical, 2);
  assert.equal(entries[0].surfaceHash, 'a'.repeat(64));
  assert.equal(entries[1].command, 'snapshot-config');
  assert.ok(entries[0].ts.endsWith('Z'));
});

test('readJournal rejects corrupt lines with line numbers; missing file is a clear error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-journal-'));
  const bad = join(dir, 'bad.jsonl');
  writeFileSync(bad, '{"ok":true}\nnot json\n');
  await assert.rejects(() => readJournal(bad), /line 2 is not valid JSON/);
  await assert.rejects(() => readJournal(join(dir, 'nope.jsonl')), /cannot read journal/);
});

test('renderHistoryText shows verdicts and short hash transitions; empty journal says so', () => {
  const text = renderHistoryText([
    { ts: '2026-12-16T00:00:00.000Z', server: 'demo', verdict: 'clean', findings: { total: 0, critical: 0, high: 0 }, surfaceHash: 'abcd1234ef', currentSurfaceHash: 'abcd1234ef' },
  ]);
  assert.match(text, /demo/);
  assert.match(text, /clean/);
  assert.match(text, /abcd1234/);
  assert.match(renderHistoryText([]), /empty/);
});
