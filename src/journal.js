// Drift journal: append-only JSONL audit trail of checks.
//
// One JSON object per line: who was checked, against which hashes, with
// what verdict. `tooldrift history` renders it back. The journal is local
// state — keep it or commit it, your call — but every entry is self-contained
// enough to audit a drift decision months later.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { computeChainedEntries, GENESIS_HASH } from './transparency.js';

export const DEFAULT_JOURNAL_PATH = '.tooldrift/journal.jsonl';

function shortHash(hash) {
  return hash ? String(hash).slice(0, 8) : '--------';
}

export function makeJournalEntry({ command, server, before, after, verdict, findingsBySeverity, total }) {
  return {
    ts: new Date().toISOString(),
    command,
    server: server ?? null,
    surfaceHash: before?.surfaceHash ?? null,
    contentHash: before?.contentHash ?? null,
    currentSurfaceHash: after?.surfaceHash ?? null,
    currentContentHash: after?.contentHash ?? null,
    verdict: verdict ?? null,
    findings: {
      total: total ?? 0,
      critical: findingsBySeverity?.critical ?? 0,
      high: findingsBySeverity?.high ?? 0,
      medium: findingsBySeverity?.medium ?? 0,
      low: findingsBySeverity?.low ?? 0,
      info: findingsBySeverity?.info ?? 0,
    },
  };
}

export async function appendJournal(path, entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  if (list.length === 0) return;
  // Chain-link new entries to the existing tail (see transparency.js), so
  // the journal itself is tamper-evident via `verify-log --log <journal>`.
  let prev = GENESIS_HASH;
  try {
    const existing = await readJournal(path);
    const last = existing.at(-1);
    if (last && typeof last.hash === 'string') prev = last.hash;
  } catch {
    prev = GENESIS_HASH;
  }
  const chained = computeChainedEntries(list, prev);
  await mkdir(dirname(path) || '.', { recursive: true });
  const text = chained.map((e) => JSON.stringify(e)).join('\n') + '\n';
  await appendFile(path, text, 'utf8');
  return chained;
}

export async function readJournal(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read journal ${path}: ${err.message}`);
  }
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`journal ${path} line ${i + 1} is not valid JSON: ${err.message}`);
    }
  }
  return entries;
}

export function renderHistoryText(entries) {
  if (entries.length === 0) return 'journal is empty — no checks recorded yet.\n';
  const lines = [`tooldrift history (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'})`, ''];
  const header = `${'timestamp'.padEnd(21)} ${'server'.padEnd(24)} ${'verdict'.padEnd(13)} ${'findings'.padEnd(12)} surface→current`;
  lines.push(header, '-'.repeat(header.length));
  for (const e of entries) {
    const f = e.findings ?? {};
    const counts = `${f.total ?? 0} (${f.critical ?? 0}c/${f.high ?? 0}h)`;
    lines.push(
      `${String(e.ts ?? '').padEnd(21)} ${String(e.server ?? '?').padEnd(24)} ${String(e.verdict ?? '?').padEnd(13)} ${counts.padEnd(12)} ${shortHash(e.surfaceHash)}→${shortHash(e.currentSurfaceHash)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}
