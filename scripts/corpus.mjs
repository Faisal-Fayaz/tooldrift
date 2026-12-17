#!/usr/bin/env node
// Corpus runner: captures real, popular MCP servers and diffs them against
// committed baselines in corpus/snapshots/.
//
//   node scripts/corpus.mjs --capture   write corpus/snapshots/<name>.json
//   node scripts/corpus.mjs --check [--out report.md] [--fail-on high]
//                                       capture current, diff vs committed
//
// Used weekly by .github/workflows/corpus.yml. The corpus exists to prove
// the classifier against the wild: servers neither we nor our fixtures
// control, updated on somebody else's schedule.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEVERITY_RANK } from '../src/classify.js';
import { diffSnapshots } from '../src/diff.js';
import { captureSnapshot } from '../src/mcp-client.js';
import { loadSnapshotFile, normalizeSnapshot, saveSnapshot } from '../src/snapshot.js';
import { renderText } from '../src/report.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = join(root, 'corpus', 'servers.json');
const snapshotsDir = join(root, 'corpus', 'snapshots');

function parseArgs(argv) {
  const opts = { mode: 'check', out: null, failOn: 'high', timeout: 180_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--capture') opts.mode = 'capture';
    else if (arg === '--check') opts.mode = 'check';
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--fail-on') opts.failOn = argv[++i];
    else if (arg === '--timeout') opts.timeout = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

async function loadManifest() {
  const raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!Array.isArray(raw.servers)) throw new Error('corpus/servers.json must contain a "servers" array');
  return raw.servers;
}

/**
 * Some servers embed the absolute workspace path in model-facing text
 * (mcp-server-git's instructions name the confined repository verbatim).
 * That path differs between a laptop and CI by construction, so corpus
 * captures normalise "<…>/tooldrift" paths to a placeholder on BOTH the
 * baseline and the live capture before diffing/hashing.
 */
function normalizeWorkspacePaths(value) {
  if (typeof value === 'string') {
    return value
      .replaceAll(process.cwd(), '<workspace>')
      .replace(/\/(?:home|Users)\/[^\s"']*?\/tooldrift\b/g, '<workspace>');
  }
  if (Array.isArray(value)) return value.map(normalizeWorkspacePaths);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeWorkspacePaths(v);
    return out;
  }
  return value;
}

function normalizedSnapshot(snapshot) {
  return normalizeSnapshot(normalizeWorkspacePaths(snapshot));
}

async function capture(entry, timeout) {
  const [command, ...args] = entry.command;
  const snapshot = await captureSnapshot(command, args, { timeoutMs: timeout, env: entry.env ?? {} });
  return normalizedSnapshot(snapshot);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('usage: node scripts/corpus.mjs (--capture | --check [--out file] [--fail-on severity])\n');
    return 0;
  }
  const servers = await loadManifest();
  await mkdir(snapshotsDir, { recursive: true });

  if (opts.mode === 'capture') {
    for (const entry of servers) {
      process.stderr.write(`corpus: capturing ${entry.name} (${entry.command.join(' ')}) …\n`);
      const snapshot = await capture(entry, opts.timeout);
      const dest = join(snapshotsDir, `${entry.name}.json`);
      await saveSnapshot(snapshot, dest);
      process.stderr.write(
        `corpus: ${entry.name} -> ${snapshot.tools.length} tools, ${snapshot.prompts.length} prompts (surface ${snapshot.surfaceHash.slice(0, 12)})\n`,
      );
    }
    return 0;
  }

  const reports = [];
  let worstRank = Infinity;
  let failures = 0;
  const threshold = opts.failOn === 'any' ? SEVERITY_RANK.info : SEVERITY_RANK[opts.failOn];

  for (const entry of servers) {
    process.stderr.write(`corpus: checking ${entry.name} …\n`);
    const baselinePath = join(snapshotsDir, `${entry.name}.json`);
    let baseline;
    try {
      baseline = normalizedSnapshot(await loadSnapshotFile(baselinePath));
    } catch (err) {
      failures++;
      reports.push(`# corpus: ${entry.name}\n\nBASELINE ERROR: ${err.message}\n`);
      continue;
    }
    let current;
    try {
      current = await capture(entry, opts.timeout);
    } catch (err) {
      failures++;
      reports.push(`# corpus: ${entry.name}\n\nCAPTURE ERROR: ${err.message}\n`);
      continue;
    }
    const diff = diffSnapshots(baseline, current);
    reports.push(`# corpus: ${entry.name}\n\n${renderText(diff, { baseline: baselinePath, current: entry.command.join(' ') })}`);
    for (const finding of diff.findings) {
      worstRank = Math.min(worstRank, SEVERITY_RANK[finding.severity]);
    }
  }

  const report = reports.join('\n');
  if (opts.out) {
    await writeFile(opts.out, report, 'utf8');
    process.stderr.write(`corpus: wrote report to ${opts.out}\n`);
  } else {
    process.stdout.write(report);
  }
  if (failures > 0) return 2;
  return worstRank <= threshold ? 1 : 0;
}

process.exitCode = await main().catch((err) => {
  console.error(`corpus: error: ${err.message}`);
  return 2;
});
