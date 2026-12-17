// Transparency log: hash-chained, append-only record of approvals/signings.
//
// Each entry links to the previous entry's hash (`prevHash`) and carries its
// own `hash` over the canonical entry content. Rewriting, deleting, or
// reordering any historical entry breaks every link after it, which
// `verify-log` detects. One signer proves one approval; the chain proves
// the *history* of approvals hasn't been rewritten.
//
// The same chaining is applied to journal entries on append (journal.js),
// so both JSONL logs verify with the same `verifyChain`.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { sha256, stableStringify } from './snapshot.js';

export const GENESIS_HASH = '0'.repeat(64);
export const DEFAULT_LOG_PATH = '.tooldrift/transparency.jsonl';

/**
 * Given entries (without prevHash/hash yet) and the hash to chain from,
 * return copies with prevHash/hash filled in, chained in order.
 */
export function computeChainedEntries(entries, prevHash = GENESIS_HASH) {
  let prev = prevHash;
  return entries.map((entry) => {
    const base = { ...entry, prevHash: prev };
    const hash = sha256(stableStringify(base));
    prev = hash;
    return { ...base, hash };
  });
}

export function entryHash(entry) {
  const { hash, ...rest } = entry;
  return sha256(stableStringify(rest));
}

export async function readLogEntries(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read log ${path}: ${err.message}`);
  }
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`log ${path} line ${i + 1} is not valid JSON: ${err.message}`);
    }
  }
  return entries;
}

async function readEntriesIfPresent(path) {
  try {
    return await readLogEntries(path);
  } catch {
    return [];
  }
}

/**
 * Append entries to a chained JSONL log (creating it if needed).
 * Returns the chained entries as written.
 */
export async function appendChainedEntries(path, entries) {
  if (!entries || entries.length === 0) return [];
  const existing = await readEntriesIfPresent(path);
  const prev = existing.at(-1)?.hash && typeof existing.at(-1).hash === 'string' ? existing.at(-1).hash : GENESIS_HASH;
  const chained = computeChainedEntries(entries, prev);
  await mkdir(dirname(path) || '.', { recursive: true });
  await appendFile(path, `${chained.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return chained;
}

/** Append one transparency entry describing a signing/approval event. */
export async function appendTransparencyEntry(path, { kind, subject, surfaceHash, contentHash, fingerprint, note }) {
  const entry = {
    v: 1,
    ts: new Date().toISOString(),
    kind,
    subject: subject ?? null,
    surfaceHash: surfaceHash ?? null,
    contentHash: contentHash ?? null,
    fingerprint: fingerprint ?? null,
    ...(note ? { note } : {}),
  };
  const [written] = await appendChainedEntries(path, [entry]);
  return written;
}

/**
 * Verify a chain of entries: genesis link, prevHash linkage, and each
 * entry's self-hash. Returns { ok, checked, failures: [{index, reason}] }.
 */
export function verifyChain(entries) {
  const failures = [];
  let prev = GENESIS_HASH;
  entries.forEach((entry, index) => {
    if (entry.prevHash !== prev) {
      failures.push({ index, reason: `prevHash mismatch (expected ${prev.slice(0, 12)}…, got ${String(entry.prevHash).slice(0, 12)}…)` });
    }
    if (typeof entry.hash !== 'string' || entry.hash !== entryHash(entry)) {
      failures.push({ index, reason: 'entry hash does not match its content (entry was modified)' });
    }
    prev = typeof entry.hash === 'string' ? entry.hash : prev;
  });
  return { ok: failures.length === 0, checked: entries.length, failures };
}
