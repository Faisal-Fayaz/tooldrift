// tooldrift CLI.
//
//   tooldrift snapshot --out baseline.json -- <server command...>
//   tooldrift snapshot --from tools-list.json --out baseline.json
//   tooldrift diff baseline.json current.json [--format text|json|markdown]
//   tooldrift check --baseline baseline.json -- <server command...>
//
// Exit codes: 0 = no findings at/above --fail-on, 1 = findings, 2 = error.
// An unreachable server is an error, never a clean result.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverAgentConfigs, loadAgentConfigFile, mergeDiscoveredConfigs } from './agent-config.js';
import { SEVERITY_RANK, severityRank } from './classify.js';
import { applySuppressions, loadConfigForDiff } from './config.js';
import { diffSnapshots } from './diff.js';
import { generateToolwallPolicy, snapshotFromCanaryReport } from './integrations.js';
import { captureSnapshot } from './mcp-client.js';
import {
  appendJournal,
  DEFAULT_JOURNAL_PATH,
  makeJournalEntry,
  readJournal,
  renderHistoryText,
} from './journal.js';
import { captureSnapshotRemote } from './remote-client.js';
import { render, renderSarifMulti } from './report.js';
import {
  generateSigningKeys,
  loadSignatureFile,
  readPrivateKey,
  readPublicKey,
  saveSignatureFile,
  signSnapshot,
  verifySnapshotSignature,
} from './signing.js';
import { loadSnapshotFile, normalizeSnapshot, saveSnapshot } from './snapshot.js';
import {
  appendTransparencyEntry,
  DEFAULT_LOG_PATH,
  readLogEntries,
  verifyChain,
} from './transparency.js';

const FORMATS = ['text', 'json', 'markdown', 'sarif'];
const FAIL_ON_VALUES = ['critical', 'high', 'medium', 'low', 'info', 'any', 'never'];

export const HELP = `tooldrift — semantic drift reports for MCP tool surfaces

Usage:
  tooldrift snapshot --out <file> -- <server command...>
      Capture a server's tools/list (+ serverInfo/instructions) into a snapshot file.
  tooldrift snapshot --from <tools-list.json> --out <file>
      Normalise an existing tools/list dump into a snapshot file.
  tooldrift diff <baseline.json> <current.json> [options]
      Diff two snapshots and explain what changed, classified by risk.
  tooldrift check --baseline <file> -- <server command...>
      Capture the live server and diff it against a baseline snapshot.
  tooldrift check --baseline <file> --url <https://host/mcp>
      Same, for a remote server (streamable HTTP or legacy SSE).
  tooldrift accept --baseline <file> [--note "..."] -- <server command...>
      Re-baseline: mark the current surface as reviewed/approved.
  tooldrift policy --baseline <a> --current <b> [--out policy.json]
      Emit a toolwall policy gating the tools that drifted dangerously.
  tooldrift import-canary --from <surface.json> --out <snapshot.json>
      Seed a baseline from a canary surface dump.
  tooldrift render --diff <diff.json> [--format markdown|sarif|…]
      Re-render a JSON diff in another format without re-capturing.
  tooldrift check-config --from-config <agent-config> --baselines <dir>
      Snapshot/check EVERY server in an agent MCP config (Claude/Cursor/VS Code/OpenCode).
  tooldrift snapshot-config --from-config <agent-config> --baselines <dir>
      (Re)write baselines for every server in an agent MCP config.
  tooldrift history [--journal <path>]
      Show the drift journal: every recorded check, oldest first.
  tooldrift keygen [--out-dir <dir>] / sign / verify
      Ed25519-sign baselines; verify them in CI with --require-signature.
  tooldrift verify-log [--log <path>]
      Verify a transparency/journal hash chain (tamper evidence).
  tooldrift doctor
      Diagnose Node, discovered configs, baselines, journal, and keys.
  tooldrift completions <bash|zsh|fish>
      Print a shell completion script.
  tooldrift watch [--from-config <path>] [--interval <seconds>] [--once]
      Poll configured servers; alert when one drifts unsafe. (--discover works
      on check-config/snapshot-config/watch too: find agent configs for you.)

Options (diff/check):
  --format <text|json|markdown|sarif>  Report format (default: text)
  --fail-on <severity>            Exit 1 at/above this severity:
                                  critical|high|medium|low|info|any|never (default: high)
  --out <file>                    Write the report to a file instead of stdout
  --config <file>                 Suppressions config (default: .tooldriftrc.json if present)

Options (check):
  --journal <path>                Append this check to a drift journal (JSONL)

Options (check-config/snapshot-config):
  --from-config <path>            Agent MCP config file to read servers from
  --baselines <dir>               Baseline snapshot directory (default: .tooldrift)
  --require-baseline              check-config: a missing baseline is a failure
  --journal <path>                Journal path (default: <baselines>/journal.jsonl)
  --no-journal                    Disable journaling

Options (snapshot/check/accept):
  --timeout <ms>                  Server handshake timeout (default: 20000)
  --env KEY=VALUE                 Environment variable for the server (repeatable)
  --url <url>                     Remote server instead of a local command
  --header KEY: VALUE             Header for --url requests (repeatable)
  --transport http|sse|auto       Remote transport (default: inferred from the URL)

Exit codes:
  0  no findings at or above --fail-on
  1  findings at or above --fail-on
  2  error (bad arguments, unreadable snapshot, unreachable server)

Examples:
  tooldrift snapshot --out baseline.json -- npx -y some-mcp-server
  tooldrift check --baseline baseline.json --format markdown -- npx -y some-mcp-server
  tooldrift diff baseline.json tools-list.json --fail-on critical
`;

const COMMAND_HELP = {
  snapshot: `tooldrift snapshot — capture an MCP server's advertised surface

Usage:
  tooldrift snapshot --out <file> -- <server command...>
  tooldrift snapshot --from <tools-list.json> --out <file>
  tooldrift snapshot --out <file> --url <https://host/mcp>

Options:
  --out <file>       Write the snapshot here (default: stdout)
  --from <file>      Ingest a tools/list JSON file instead of running a server
  --url <url>        Remote server (streamable HTTP or legacy SSE)
  --header K: V      Header for --url (repeatable)
  --transport <t>    http|sse|auto (default: inferred from URL)
  --timeout <ms>     Server handshake timeout (default: 20000)
  --env KEY=VALUE    Environment variable for the server (repeatable)
`,
  diff: `tooldrift diff — explain what changed between two snapshots

Usage:
  tooldrift diff <baseline.json> <current.json> [options]
  tooldrift diff --baseline <file> --current <file> [options]

Either file may be a tooldrift snapshot or a raw tools/list response.

Options:
  --format <text|json|markdown|sarif>  (default: text)
  --fail-on <severity>           critical|high|medium|low|info|any|never (default: high)
  --out <file>                   Write the report to a file instead of stdout
  --config <file>                Suppressions config (default: .tooldriftrc.json if present)
`,
  check: `tooldrift check — capture a live server and diff it against a baseline

Usage:
  tooldrift check --baseline <file> -- <server command...>
  tooldrift check --baseline <file> --url <https://host/mcp>

Options:
  --format <text|json|markdown|sarif>  (default: text)
  --fail-on <severity>           critical|high|medium|low|info|any|never (default: high)
  --out <file>                   Write the report to a file instead of stdout
  --config <file>                Suppressions config (default: .tooldriftrc.json if present)
  --journal <path>               Append this check to a drift journal (JSONL)
  --url <url>                    Remote server instead of a local command
  --header K: V                  Header for --url (repeatable)
  --transport <t>                http|sse|auto (default: inferred from URL)
  --timeout <ms>                 Server handshake timeout (default: 20000)
  --env KEY=VALUE                Environment variable for the server (repeatable)
`,
  accept: `tooldrift accept — re-baseline after reviewing drift

Usage:
  tooldrift accept --baseline <file> [--note "..."] [--by <who>] -- <server command...>
  tooldrift accept --baseline <file> --from <current-snapshot.json>

Prints the drift report, then overwrites the baseline with the current
surface, stamped with approval metadata (from-hashes, note, approver).
`,
  policy: `tooldrift policy — generate a toolwall policy from a drift diff

Usage:
  tooldrift policy --baseline <a.json> --current <b.json> [--out policy.json]
  tooldrift policy --diff <diff.json> [--out policy.json]

Critical findings -> deny, high -> ask, below that -> no rule.
`,
  'check-config': `tooldrift check-config — check every server in an agent MCP config

Usage:
  tooldrift check-config --from-config <agent-config.json> [--baselines <dir>]

Reads Claude/Desktop/Code/Cursor/VS Code ("mcpServers"/"servers") or OpenCode
("mcp") configs, captures each server, and diffs it against
<baselines>/<server>.json. A server with no baseline yet gets one written
and is reported as "new" (use --require-baseline to fail instead).

Options:
  --baselines <dir>      Baseline directory (default: .tooldrift)
  --require-baseline     Missing baseline = failure (exit 1)
  --format <fmt>         text|json|markdown|sarif (default: text)
  --fail-on <severity>   critical|high|medium|low|info|any|never (default: high)
  --config <file>        Suppressions config (.tooldriftrc.json auto-discovered)
  --journal <path>       Journal path (default: <baselines>/journal.jsonl)
  --no-journal           Disable journaling
  --timeout <ms>         Per-server handshake timeout (default: 20000)
  --env KEY=VALUE        Extra env for stdio servers (repeatable)
`,
  'snapshot-config': `tooldrift snapshot-config — (re)write baselines for every configured server

Usage:
  tooldrift snapshot-config --from-config <agent-config.json> [--baselines <dir>]

Options:
  --baselines <dir>      Baseline directory (default: .tooldrift)
  --journal <path>       Journal path (default: <baselines>/journal.jsonl)
  --no-journal           Disable journaling
  --format <text|json>   (default: text)
  --timeout <ms>         Per-server handshake timeout (default: 20000)
  --env KEY=VALUE        Extra env for stdio servers (repeatable)
`,
  watch: `tooldrift watch — poll agent-config servers and alert on drift transitions

Usage:
  tooldrift watch [--from-config <path> | --discover] [--baselines <dir>] [options]

Polls every server like check-config on an interval, journals every poll,
and alerts (desktop notification + optional webhook) only when a server's
status *worsens* (clean -> drift -> unsafe-drift). The first poll sets the
baseline state without alerting. Ctrl-C stops cleanly.

Options:
  --interval <seconds>   Poll interval (default: 300)
  --once                 Single poll, exit like check-config (CI/testing)
  --webhook <url>        POST a JSON alert to this URL on transitions
  --no-notify            Disable desktop notifications
  --from-config <path>   Agent config (default: auto-discovered)
  --discover             Discover agent configs on this machine
  --baselines <dir>      Baseline directory (default: .tooldrift)
  --require-baseline     Missing baseline = failure
  --config <file>        Suppressions config (.tooldriftrc.json auto-discovered)
  --journal <path>       Journal path (default: <baselines>/journal.jsonl)
  --no-journal           Disable journaling
  --timeout <ms>         Per-server handshake timeout (default: 20000)
  --env KEY=VALUE        Extra env for stdio servers (repeatable)
`,
  history: `tooldrift history — show the drift journal

Usage:
  tooldrift history [--journal <path>] [--format text|json] [--limit <n>]

Options:
  --journal <path>       (default: .tooldrift/journal.jsonl)
  --format <text|json>   (default: text)
  --limit <n>            Show only the last n entries
`,
  keygen: `tooldrift keygen — create an Ed25519 signing keypair for baselines

Usage:
  tooldrift keygen [--out-dir <dir>] [--force]

Writes tooldrift.key (private, mode 600 — keep offline) and tooldrift.pub
(public — share freely, commit it). Refuses to overwrite without --force.
`,
  sign: `tooldrift sign — sign a baseline snapshot

Usage:
  tooldrift sign --baseline <snapshot.json> --key <private-key.pem> [--out <sigfile>]

Writes <baseline>.sig next to the snapshot by default. Also available as
--sign-key on accept/snapshot-config/check-config.
`,
  verify: `tooldrift verify — verify a baseline's signature

Usage:
  tooldrift verify --baseline <snapshot.json> --public-key <public-key.pem> [--sig <sigfile>]

Exit 0 = valid, 1 = invalid, 2 = error. diff/check accept the same
--public-key plus --require-signature to enforce signing in CI.
Add --log <path> to also verify a transparency/journal hash chain.
`,
  'verify-log': `tooldrift verify-log — verify a transparency/journal hash chain

Usage:
  tooldrift verify-log [--log <path>]

Replays the prevHash chain over a transparency log (or a journal written
by current versions) and reports any rewritten, deleted, or reordered
entries. Exit 0 = chain intact, 1 = broken, 2 = unreadable.
`,
  doctor: `tooldrift doctor — diagnose configs, baselines, journal, and keys

Usage:
  tooldrift doctor [--baselines <dir>] [--from-config <path>]

Checks: Node version, auto-discovered agent configs (+ server counts),
baseline directory validity, journal readability, signing keys.
`,
  completions: `tooldrift completions — print a shell completion script

Usage:
  tooldrift completions <bash|zsh|fish>
`,
  render: `tooldrift render — re-render a JSON diff in another format

Usage:
  tooldrift render --diff <diff.json> [--format text|json|markdown|sarif] [--out <file>]

Capture once with --format json, then render for PR comments, terminals,
or code scanning without re-running the server.
`,
  'import-canary': `tooldrift import-canary — seed a baseline from a canary surface dump

Usage:
  tooldrift import-canary --from <surface.json> --out <snapshot.json>

Accepts a canary Surface ({server, tools, prompts}) or a document embedding
one under "surface". A bare canary report.json (hashes only, no surface)
cannot seed a baseline and is rejected with guidance.
`,
};

function takeValue(args, i, flag) {
  if (i + 1 >= args.length) throw new Error(`flag ${flag} requires a value`);
  return args[i + 1];
}

function parseFailOn(value) {
  if (!FAIL_ON_VALUES.includes(value)) {
    throw new Error(`invalid --fail-on "${value}" (expected one of ${FAIL_ON_VALUES.join('|')})`);
  }
  return value;
}

function parseFormat(value) {
  if (!FORMATS.includes(value)) {
    throw new Error(`invalid --format "${value}" (expected one of ${FORMATS.join('|')})`);
  }
  return value;
}

function exitCodeFor(diff, failOn) {
  if (failOn === 'never') return 0;
  const threshold = failOn === 'any' ? SEVERITY_RANK.info : SEVERITY_RANK[failOn];
  return diff.findings.some((f) => severityRank(f.severity) <= threshold) ? 1 : 0;
}

async function emitReport(report, out) {
  if (out) {
    await writeFile(out, report, 'utf8');
    console.error(`tooldrift: wrote report to ${out}`);
  } else {
    process.stdout.write(report);
  }
}

function parseHeaderPair(pair, headers) {
  const colon = pair.indexOf(':');
  if (colon <= 0) throw new Error(`invalid --header "${pair}" (expected "Name: value")`);
  headers[pair.slice(0, colon).trim()] = pair.slice(colon + 1).trim();
}

function parseTransport(value) {
  if (!['http', 'sse', 'auto'].includes(value)) {
    throw new Error(`invalid --transport "${value}" (expected http|sse|auto)`);
  }
  return value;
}

/** Capture from exactly one source: --url, a local server command. */
async function captureFromSource({ serverCmd, url, headers, transport, timeoutMs, env }) {
  if (url && serverCmd.length > 0) throw new Error('use either --url or a server command, not both');
  if (url) return captureSnapshotRemote(url, { timeoutMs, headers, transport });
  if (serverCmd.length > 0) return captureSnapshot(serverCmd[0], serverCmd.slice(1), { timeoutMs, env });
  throw new Error('requires a server command after --, or --url <url>');
}

async function withSuppressions(diff, configPath) {
  const config = await loadConfigForDiff(configPath);
  return { diff: applySuppressions(diff, config), config };
}

async function appendTransparencySafe(logPath, data) {
  if (!logPath) return null;
  try {
    return await appendTransparencyEntry(logPath, data);
  } catch (err) {
    console.error(`tooldrift: warning: could not append to transparency log ${logPath}: ${err.message}`);
    return null;
  }
}

async function assertBaselineSignature(baselinePath, snapshot, { publicKeyPath, requireSignature }) {
  if (!publicKeyPath && !requireSignature) return;
  const sigPath = `${baselinePath}.sig`;
  let sigObj = null;
  try {
    sigObj = await loadSignatureFile(sigPath);
  } catch {
    sigObj = null;
  }
  if (!sigObj) {
    if (requireSignature) {
      throw new Error(
        `baseline ${baselinePath} is not signed (missing ${sigPath}). ` +
          'Sign it with `tooldrift sign`, or drop --require-signature.',
      );
    }
    console.error(`tooldrift: warning: ${baselinePath} has no signature file to verify against --public-key`);
    return;
  }
  if (!publicKeyPath) {
    throw new Error(`baseline ${baselinePath} is signed but no --public-key was given to verify it`);
  }
  const publicKeyPem = await readPublicKey(publicKeyPath);
  const result = verifySnapshotSignature(snapshot, sigObj, publicKeyPem);
  if (!result.ok) {
    throw new Error(`baseline signature verification FAILED for ${baselinePath}: ${result.reason}`);
  }
  console.error(`tooldrift: verified signature on ${baselinePath} (fingerprint ${String(sigObj.fingerprint).slice(0, 16)}…)`);
}

async function snapshotCommand(args) {
  let out = null;
  let from = null;
  let timeoutMs = 20_000;
  const env = {};
  const headers = {};
  let url = null;
  let transport = 'auto';
  const serverCmd = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      serverCmd.push(...args.slice(i + 1));
      break;
    }
    if (serverCmd.length > 0) {
      serverCmd.push(arg);
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.snapshot);
      return 0;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg === '--from') {
      from = takeValue(args, i, arg);
      i++;
    } else if (arg === '--timeout') {
      timeoutMs = Number(takeValue(args, i, arg));
      i++;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout must be a positive number of milliseconds');
    } else if (arg === '--url') {
      url = takeValue(args, i, arg);
      i++;
    } else if (arg === '--header') {
      parseHeaderPair(takeValue(args, i, arg), headers);
      i++;
    } else if (arg === '--transport') {
      transport = parseTransport(takeValue(args, i, arg));
      i++;
    } else if (arg === '--env') {
      const pair = takeValue(args, i, arg);
      i++;
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --env "${pair}" (expected KEY=VALUE)`);
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      serverCmd.push(arg);
    }
  }

  if (from && (serverCmd.length > 0 || url)) throw new Error('use either --from <file>, --url, or a server command, not both');

  let snapshot;
  if (from) {
    snapshot = await loadSnapshotFile(from);
  } else {
    try {
      snapshot = await captureFromSource({ serverCmd, url, headers, transport, timeoutMs, env });
    } catch (err) {
      throw new Error(`snapshot requires --from <file>, --url <url>, or a server command after -- (${err.message})`);
    }
  }

  if (out) {
    await saveSnapshot(snapshot, out);
    console.error(
      `tooldrift: wrote snapshot of ${snapshot.tools.length} tools to ${out} ` +
        `(surface ${snapshot.surfaceHash.slice(0, 12)}, content ${snapshot.contentHash.slice(0, 12)})`,
    );
  } else {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  }
  return 0;
}

async function diffCommand(args) {
  let baseline = null;
  let current = null;
  let format = 'text';
  let failOn = null;
  let out = null;
  let configPath = null;
  let publicKeyPath = null;
  let requireSignature = false;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.diff);
      return 0;
    } else if (arg === '--baseline') {
      baseline = takeValue(args, i, arg);
      i++;
    } else if (arg === '--current') {
      current = takeValue(args, i, arg);
      i++;
    } else if (arg === '--format') {
      format = parseFormat(takeValue(args, i, arg));
      i++;
    } else if (arg === '--fail-on') {
      failOn = parseFailOn(takeValue(args, i, arg));
      i++;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg === '--config') {
      configPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--public-key') {
      publicKeyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--require-signature') {
      requireSignature = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!baseline && positional[0]) baseline = positional[0];
  if (!current && positional[1]) current = positional[1];
  if (!baseline || !current) {
    throw new Error('diff requires two snapshots: tooldrift diff <baseline> <current>');
  }

  const before = await loadSnapshotFile(baseline);
  await assertBaselineSignature(baseline, before, { publicKeyPath, requireSignature });
  const after = await loadSnapshotFile(current);
  const { diff, config } = await withSuppressions(diffSnapshots(before, after), configPath);
  const effectiveFailOn = failOn ?? config?.failOn ?? 'high';
  await emitReport(render(diff, { baseline, current }, format), out);
  return exitCodeFor(diff, effectiveFailOn);
}

async function checkCommand(args) {
  let baseline = null;
  let format = 'text';
  let failOn = null;
  let out = null;
  let configPath = null;
  let journalPath = null;
  let publicKeyPath = null;
  let requireSignature = false;
  let url = null;
  let transport = 'auto';
  let timeoutMs = 20_000;
  const env = {};
  const headers = {};
  const serverCmd = [];
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      serverCmd.push(...args.slice(i + 1));
      break;
    }
    if (serverCmd.length > 0) {
      serverCmd.push(arg);
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.check);
      return 0;
    } else if (arg === '--baseline') {
      baseline = takeValue(args, i, arg);
      i++;
    } else if (arg === '--format') {
      format = parseFormat(takeValue(args, i, arg));
      i++;
    } else if (arg === '--fail-on') {
      failOn = parseFailOn(takeValue(args, i, arg));
      i++;
    } else if (arg === '--url') {
      url = takeValue(args, i, arg);
      i++;
    } else if (arg === '--header') {
      parseHeaderPair(takeValue(args, i, arg), headers);
      i++;
    } else if (arg === '--transport') {
      transport = parseTransport(takeValue(args, i, arg));
      i++;
    } else if (arg === '--journal') {
      journalPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--config') {
      configPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--public-key') {
      publicKeyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--require-signature') {
      requireSignature = true;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg === '--timeout') {
      timeoutMs = Number(takeValue(args, i, arg));
      i++;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout must be a positive number of milliseconds');
    } else if (arg === '--env') {
      const pair = takeValue(args, i, arg);
      i++;
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --env "${pair}" (expected KEY=VALUE)`);
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!baseline && positional[0]) baseline = positional[0];
  if (!baseline) throw new Error('check requires a baseline: --baseline <snapshot.json>');
  if (serverCmd.length === 0 && !url) throw new Error('check requires a server command after --, or --url <url>');

  const before = await loadSnapshotFile(baseline);
  await assertBaselineSignature(baseline, before, { publicKeyPath, requireSignature });
  const after = await captureFromSource({ serverCmd, url, headers, transport, timeoutMs, env });
  const { diff, config } = await withSuppressions(diffSnapshots(before, after), configPath);
  const effectiveFailOn = failOn ?? config?.failOn ?? 'high';
  if (journalPath) {
    try {
      await appendJournal(journalPath, makeJournalEntry({
        command: 'check',
        server: after.server?.name ?? after.command ?? serverCmd.join(' '),
        before,
        after,
        verdict: diff.summary.verdict,
        findingsBySeverity: diff.summary.bySeverity,
        total: diff.summary.total,
      }));
    } catch (err) {
      console.error(`tooldrift: warning: could not write journal ${journalPath}: ${err.message}`);
    }
  }
  await emitReport(
    render(diff, { baseline, current: after.command ?? serverCmd.join(' ') }, format),
    out,
  );
  return exitCodeFor(diff, effectiveFailOn);
}

async function acceptCommand(args) {
  let baseline = null;
  let from = null;
  let out = null;
  let note = null;
  let by = null;
  let url = null;
  let transport = 'auto';
  let timeoutMs = 20_000;
  let signKeyPath = null;
  let logPath = null;
  const env = {};
  const headers = {};
  const serverCmd = [];
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      serverCmd.push(...args.slice(i + 1));
      break;
    }
    if (serverCmd.length > 0) {
      serverCmd.push(arg);
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.accept);
      return 0;
    } else if (arg === '--baseline') {
      baseline = takeValue(args, i, arg);
      i++;
    } else if (arg === '--from') {
      from = takeValue(args, i, arg);
      i++;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg === '--note') {
      note = takeValue(args, i, arg);
      i++;
    } else if (arg === '--log') {
      opts.logPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--no-log') {
      opts.noLog = true;
    } else if (arg === '--log') {
      logPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--sign-key') {
      signKeyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--by') {
      by = takeValue(args, i, arg);
      i++;
    } else if (arg === '--url') {
      url = takeValue(args, i, arg);
      i++;
    } else if (arg === '--header') {
      parseHeaderPair(takeValue(args, i, arg), headers);
      i++;
    } else if (arg === '--transport') {
      transport = parseTransport(takeValue(args, i, arg));
      i++;
    } else if (arg === '--timeout') {
      timeoutMs = Number(takeValue(args, i, arg));
      i++;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout must be a positive number of milliseconds');
    } else if (arg === '--env') {
      const pair = takeValue(args, i, arg);
      i++;
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --env "${pair}" (expected KEY=VALUE)`);
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!baseline && positional[0]) baseline = positional[0];
  if (!baseline) throw new Error('accept requires a baseline: --baseline <snapshot.json>');
  if (from && (serverCmd.length > 0 || url)) throw new Error('use either --from <file>, --url, or a server command, not both');

  const before = await loadSnapshotFile(baseline);
  const currentRaw = from
    ? await loadSnapshotFile(from)
    : await captureFromSource({ serverCmd, url, headers, transport, timeoutMs, env });

  const approval = {
    approvedAt: new Date().toISOString(),
    approvedBy: by,
    note,
    from: { surfaceHash: before.surfaceHash, contentHash: before.contentHash },
  };
  const accepted = normalizeSnapshot(currentRaw, { approval });

  // Show the reviewer exactly what they just approved.
  const diff = diffSnapshots(before, accepted);
  process.stdout.write(render(diff, { baseline, current: accepted.command ?? from ?? '(accepted)' }, 'text'));

  const destination = out ?? baseline;
  await saveSnapshot(accepted, destination);
  let acceptedSig = null;
  if (signKeyPath) {
    const privatePem = await readPrivateKey(signKeyPath);
    acceptedSig = signSnapshot(accepted, privatePem);
    await saveSignatureFile(`${destination}.sig`, acceptedSig);
    console.error(`tooldrift: signed new baseline -> ${destination}.sig`);
  }
  if (signKeyPath || logPath) {
    const { dirname: pathDirname } = await import('node:path');
    await appendTransparencySafe(logPath ?? join(pathDirname(destination), 'transparency.jsonl'), {
      kind: 'accept',
      subject: destination,
      surfaceHash: accepted.surfaceHash,
      contentHash: accepted.contentHash,
      fingerprint: acceptedSig?.fingerprint ?? null,
      note: note ?? undefined,
    });
  }
  console.error(
    `tooldrift: baseline updated -> ${destination} (approved surface ${accepted.surfaceHash.slice(0, 12)}` +
      `${note ? `, note: ${note}` : ''})`,
  );
  return 0;
}

async function policyCommand(args) {
  let baseline = null;
  let current = null;
  let diffFile = null;
  let out = null;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.policy);
      return 0;
    } else if (arg === '--baseline') {
      baseline = takeValue(args, i, arg);
      i++;
    } else if (arg === '--current') {
      current = takeValue(args, i, arg);
      i++;
    } else if (arg === '--diff') {
      diffFile = takeValue(args, i, arg);
      i++;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  let policy;
  if (diffFile) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(diffFile, 'utf8'));
    } catch (err) {
      throw new Error(`cannot read diff ${diffFile}: ${err.message}`);
    }
    if (!parsed || !Array.isArray(parsed.findings)) {
      throw new Error(`diff file ${diffFile} does not look like a tooldrift JSON diff (missing "findings" array)`);
    }
    policy = generateToolwallPolicy(parsed);
  } else {
    if (!baseline && positional[0]) baseline = positional[0];
    if (!current && positional[1]) current = positional[1];
    if (!baseline || !current) {
      throw new Error('policy requires --baseline <a> --current <b>, or --diff <diff.json>');
    }
    const before = await loadSnapshotFile(baseline);
    const after = await loadSnapshotFile(current);
    policy = generateToolwallPolicy(diffSnapshots(before, after), { before, after });
  }

  const report = `${JSON.stringify(policy, null, 2)}\n`;
  if (out) {
    await writeFile(out, report, 'utf8');
    console.error(`tooldrift: wrote toolwall policy (${policy.rules.length} rules) to ${out}`);
  } else {
    process.stdout.write(report);
  }
  return 0;
}

async function importCanaryCommand(args) {
  let from = null;
  let out = null;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP['import-canary']);
      return 0;
    } else if (arg === '--from') {
      from = takeValue(args, i, arg);
      i++;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!from && positional[0]) from = positional[0];
  if (!from) throw new Error('import-canary requires --from <surface.json>');

  let parsed;
  try {
    parsed = JSON.parse(await readFile(from, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${from}: ${err.message}`);
  }
  const snapshot = snapshotFromCanaryReport(parsed, from);

  if (out) {
    await saveSnapshot(snapshot, out);
    console.error(`tooldrift: imported canary surface (${snapshot.tools.length} tools) -> ${out}`);
  } else {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  }
  return 0;
}

async function renderCommand(args) {
  let diffFile = null;
  let format = 'text';
  let out = null;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.render);
      return 0;
    } else if (arg === '--diff') {
      diffFile = takeValue(args, i, arg);
      i++;
    } else if (arg === '--format') {
      format = parseFormat(takeValue(args, i, arg));
      i++;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!diffFile && positional[0]) diffFile = positional[0];
  if (!diffFile) throw new Error('render requires --diff <diff.json> (from `tooldrift diff/check --format json`)');

  let parsed;
  try {
    parsed = JSON.parse(await readFile(diffFile, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read diff ${diffFile}: ${err.message}`);
  }
  if (!parsed || !Array.isArray(parsed.findings) || !parsed.summary) {
    throw new Error(`diff file ${diffFile} does not look like a tooldrift JSON diff (missing findings/summary)`);
  }
  const labels = {
    baseline: parsed.baseline ?? '(baseline)',
    current: parsed.current ?? '(current)',
  };
  await emitReport(render(parsed, labels, format), out);
  return 0;
}

function safeBaselineName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, '-');
}

async function captureEntry(entry, { timeoutMs, envOverrides }) {
  if (entry.kind === 'remote') {
    return captureSnapshotRemote(entry.url, { timeoutMs, headers: entry.headers ?? {} });
  }
  return captureSnapshot(entry.command, entry.args ?? [], {
    timeoutMs,
    env: { ...entry.env, ...envOverrides },
  });
}

function parseBatchFlags(args, helpText) {
  const opts = {
    fromConfig: null,
    baselinesDir: '.tooldrift',
    format: 'text',
    failOn: null,
    configPath: null,
    journalPath: null,
    noJournal: false,
    requireBaseline: false,
    discover: false,
    intervalSeconds: 300,
    once: false,
    webhook: null,
    noNotify: false,
    publicKeyPath: null,
    requireSignature: false,
    signKeyPath: null,
    logPath: null,
    noLog: false,
    timeoutMs: 20_000,
    env: {},
  };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(helpText);
      opts.help = true;
      return opts;
    } else if (arg === '--from-config') {
      opts.fromConfig = takeValue(args, i, arg);
      i++;
    } else if (arg === '--baselines') {
      opts.baselinesDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--format') {
      opts.format = takeValue(args, i, arg);
      i++;
    } else if (arg === '--fail-on') {
      opts.failOn = parseFailOn(takeValue(args, i, arg));
      i++;
    } else if (arg === '--config') {
      opts.configPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--journal') {
      opts.journalPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--no-journal') {
      opts.noJournal = true;
    } else if (arg === '--discover') {
      opts.discover = true;
    } else if (arg === '--interval') {
      opts.intervalSeconds = Number(takeValue(args, i, arg));
      i++;
      if (!Number.isFinite(opts.intervalSeconds) || opts.intervalSeconds <= 0) throw new Error('--interval must be a positive number of seconds');
    } else if (arg === '--once') {
      opts.once = true;
    } else if (arg === '--webhook') {
      opts.webhook = takeValue(args, i, arg);
      i++;
    } else if (arg === '--public-key') {
      opts.publicKeyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--require-signature') {
      opts.requireSignature = true;
    } else if (arg === '--sign-key') {
      opts.signKeyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--no-notify') {
      opts.noNotify = true;
    } else if (arg === '--require-baseline') {
      opts.requireBaseline = true;
    } else if (arg === '--timeout') {
      opts.timeoutMs = Number(takeValue(args, i, arg));
      i++;
      if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) throw new Error('--timeout must be a positive number of milliseconds');
    } else if (arg === '--env') {
      const pair = takeValue(args, i, arg);
      i++;
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --env "${pair}" (expected KEY=VALUE)`);
      opts.env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (!opts.fromConfig && positional[0]) opts.fromConfig = positional[0];
  return opts;
}

async function appendBatchJournal(opts, entries) {
  if (opts.noJournal || entries.length === 0) return;
  const journalPath = opts.journalPath ?? join(opts.baselinesDir, 'journal.jsonl');
  try {
    await appendJournal(journalPath, entries);
  } catch (err) {
    console.error(`tooldrift: warning: could not write journal ${journalPath}: ${err.message}`);
  }
}

async function resolveBatchServers(opts) {
  if (opts.fromConfig) {
    const parsed = await loadAgentConfigFile(opts.fromConfig);
    return {
      servers: parsed.servers.map((s) => ({ ...s, sourcePath: opts.fromConfig })),
      formatLabel: parsed.format,
      sourceLabel: opts.fromConfig,
      discovered: null,
    };
  }
  const discovered = await discoverAgentConfigs();
  if (discovered.found.length === 0) {
    const searched = discovered.candidates.map((c) => `  ${c.path}`).join('\n');
    throw new Error(
      'no agent MCP config found. Searched:\n' + searched +
        '\nPass --from-config <path> to point at a config explicitly.',
    );
  }
  const merged = mergeDiscoveredConfigs(discovered.found);
  for (const dup of merged.duplicates) {
    console.error(`tooldrift: warning: duplicate server "${dup.name}" in ${dup.dropped} (keeping ${dup.kept})`);
  }
  for (const skip of discovered.skipped) {
    console.error(`tooldrift: warning: skipping ${skip.path}: ${skip.reason}`);
  }
  return {
    servers: merged.servers,
    formatLabel: `discovered (${discovered.found.map((f) => f.label).join(', ')})`,
    sourceLabel: discovered.found.map((f) => f.path).join(', '),
    discovered,
  };
}

async function executeCheckConfig(opts) {
  const resolved = await resolveBatchServers(opts);

  const suppressionConfig = await loadConfigForDiff(opts.configPath);
  const effectiveFailOn = opts.failOn ?? suppressionConfig?.failOn ?? 'high';

  const results = [];
  const journalEntries = [];
  let sawCaptureError = false;
  let sawMissingBaseline = false;

  for (const entry of resolved.servers) {
    const baselinePath = join(opts.baselinesDir, `${safeBaselineName(entry.name)}.json`);
    let current;
    try {
      current = await captureEntry(entry, { timeoutMs: opts.timeoutMs, envOverrides: opts.env });
    } catch (err) {
      sawCaptureError = true;
      results.push({ name: entry.name, status: 'error', baseline: baselinePath, error: err.message });
      continue;
    }

    let baseline = null;
    try {
      baseline = await loadSnapshotFile(baselinePath);
    } catch {
      baseline = null; // not written yet (or unreadable — treated as missing below)
    }

    if (!baseline) {
      if (opts.requireBaseline) {
        sawMissingBaseline = true;
        results.push({ name: entry.name, status: 'missing-baseline', baseline: baselinePath, current });
        continue;
      }
      await saveSnapshot(current, baselinePath);
      if (opts.signKeyPath) {
        const privatePem = await readPrivateKey(opts.signKeyPath);
        const sigObj = signSnapshot(current, privatePem);
        await saveSignatureFile(`${baselinePath}.sig`, sigObj);
        await appendTransparencySafe(opts.noLog ? null : (opts.logPath ?? join(opts.baselinesDir, 'transparency.jsonl')), {
          kind: 'sign',
          subject: baselinePath,
          surfaceHash: sigObj.surfaceHash,
          contentHash: sigObj.contentHash,
          fingerprint: sigObj.fingerprint,
        });
      }
      results.push({ name: entry.name, status: 'new', baseline: baselinePath, current });
      journalEntries.push(
        makeJournalEntry({
          command: 'check-config',
          server: entry.name,
          before: null,
          after: current,
          verdict: 'baseline-created',
          findingsBySeverity: null,
          total: 0,
        }),
      );
      continue;
    }

    await assertBaselineSignature(baselinePath, baseline, {
      publicKeyPath: opts.publicKeyPath,
      requireSignature: opts.requireSignature,
    });
    const { diff } = await withSuppressions(diffSnapshots(baseline, current), opts.configPath);
    results.push({ name: entry.name, status: diff.summary.verdict, baseline: baselinePath, current, diff });
    journalEntries.push(
      makeJournalEntry({
        command: 'check-config',
        server: entry.name,
        before: baseline,
        after: current,
        verdict: diff.summary.verdict,
        findingsBySeverity: diff.summary.bySeverity,
        total: diff.summary.total,
      }),
    );
  }

  await appendBatchJournal(opts, journalEntries);
  return { results, resolved, effectiveFailOn, sawCaptureError, sawMissingBaseline };
}

async function checkConfigCommand(args) {
  const opts = parseBatchFlags(args, COMMAND_HELP['check-config']);
  if (opts.help) return 0;
  if (!['text', 'json', 'markdown', 'sarif'].includes(opts.format)) {
    throw new Error(`invalid --format "${opts.format}" (expected text|json|markdown|sarif)`);
  }
  const { results, resolved, effectiveFailOn, sawCaptureError, sawMissingBaseline } =
    await executeCheckConfig(opts);


  const labelFor = (r) => ({ baseline: r.baseline, current: r.current?.command ?? '(captured)' });
  if (opts.format === 'json') {
    const payload = {
      config: resolved.sourceLabel,
      format: resolved.formatLabel,
      baselinesDir: opts.baselinesDir,
      servers: results.map((r) => ({
        name: r.name,
        status: r.status,
        ...(r.error ? { error: r.error } : {}),
        ...(r.diff ? { summary: r.diff.summary, findings: r.diff.findings, suppressedFindings: r.diff.suppressedFindings ?? [] } : {}),
        ...(r.current
          ? {
              current: {
                server: r.current.server,
                tools: r.current.tools.length,
                prompts: (r.current.prompts ?? []).length,
                resources: (r.current.resources ?? []).length,
                surfaceHash: r.current.surfaceHash,
                contentHash: r.current.contentHash,
              },
            }
          : {}),
      })),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (opts.format === 'sarif') {
    const items = results.filter((r) => r.diff).map((r) => ({ diff: r.diff, labels: labelFor(r) }));
    process.stdout.write(renderSarifMulti(items));
  } else if (opts.format === 'markdown') {
    const lines = [`## tooldrift check-config — ${resolved.sourceLabel}`, ''];
    for (const r of results) {
      lines.push(`- **${r.name}**: ${r.status}${r.error ? ` — ${r.error}` : ''}`);
    }
    lines.push('');
    for (const r of results) {
      if (!r.diff) continue;
      lines.push(render(r.diff, labelFor(r), 'markdown'));
    }
    process.stdout.write(lines.join('\n'));
  } else {
    const lines = [`tooldrift check-config — ${resolved.sourceLabel} (${resolved.servers.length} servers, format: ${resolved.formatLabel})`, ''];
    for (const r of results) {
      if (r.status === 'error') lines.push(`${r.name}: ERROR — ${r.error}`);
      else if (r.status === 'new') lines.push(`${r.name}: NEW — baseline written to ${r.baseline}`);
      else if (r.status === 'missing-baseline') lines.push(`${r.name}: MISSING BASELINE — ${r.baseline}`);
      else {
        const c = r.current;
        lines.push(
          `${r.name}: ${r.status.toUpperCase()} (${c.tools.length} tools, ${(c.prompts ?? []).length} prompts, ${(c.resources ?? []).length} resources; ${r.diff.summary.total} findings)`,
        );
      }
    }
    lines.push('');
    for (const r of results) {
      if (!r.diff) continue;
      lines.push(render(r.diff, labelFor(r), 'text'));
      lines.push('');
    }
    process.stdout.write(lines.join('\n'));
  }

  if (sawCaptureError) return 2;
  if (sawMissingBaseline) return 1;
  const anyFailing = results.some((r) => r.diff && exitCodeFor(r.diff, effectiveFailOn) === 1);
  return anyFailing ? 1 : 0;
}

async function snapshotConfigCommand(args) {
  const opts = parseBatchFlags(args, COMMAND_HELP['snapshot-config']);
  if (opts.help) return 0;
  if (!['text', 'json'].includes(opts.format)) {
    throw new Error(`invalid --format "${opts.format}" for snapshot-config (expected text|json)`);
  }
  const resolved = await resolveBatchServers(opts);

  const results = [];
  const journalEntries = [];
  let sawError = false;
  for (const entry of resolved.servers) {
    const baselinePath = join(opts.baselinesDir, `${safeBaselineName(entry.name)}.json`);
    try {
      const current = await captureEntry(entry, { timeoutMs: opts.timeoutMs, envOverrides: opts.env });
      await saveSnapshot(current, baselinePath);
      if (opts.signKeyPath) {
        const privatePem = await readPrivateKey(opts.signKeyPath);
        const sigObj = signSnapshot(current, privatePem);
        await saveSignatureFile(`${baselinePath}.sig`, sigObj);
        await appendTransparencySafe(opts.noLog ? null : (opts.logPath ?? join(opts.baselinesDir, 'transparency.jsonl')), {
          kind: 'sign',
          subject: baselinePath,
          surfaceHash: sigObj.surfaceHash,
          contentHash: sigObj.contentHash,
          fingerprint: sigObj.fingerprint,
        });
      }
      results.push({ name: entry.name, status: 'snapshot', baseline: baselinePath, current });
      journalEntries.push(
        makeJournalEntry({
          command: 'snapshot-config',
          server: entry.name,
          before: null,
          after: current,
          verdict: 'baseline',
          findingsBySeverity: null,
          total: 0,
        }),
      );
    } catch (err) {
      sawError = true;
      results.push({ name: entry.name, status: 'error', baseline: baselinePath, error: err.message });
    }
  }
  await appendBatchJournal(opts, journalEntries);

  if (opts.format === 'json') {
    process.stdout.write(`${JSON.stringify({ config: resolved.sourceLabel, baselinesDir: opts.baselinesDir, servers: results.map((r) => ({ name: r.name, status: r.status, baseline: r.baseline, ...(r.error ? { error: r.error } : {}) })) }, null, 2)}\n`);
  } else {
    const lines = [`tooldrift snapshot-config — ${resolved.sourceLabel} (${resolved.servers.length} servers)`, ''];
    for (const r of results) {
      if (r.status === 'error') lines.push(`${r.name}: ERROR — ${r.error}`);
      else lines.push(`${r.name}: wrote ${r.baseline} (${r.current.tools.length} tools, ${(r.current.prompts ?? []).length} prompts, ${(r.current.resources ?? []).length} resources)`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return sawError ? 2 : 0;
}

const WATCH_STATUS_RANK = {
  clean: 0,
  new: 0,
  'baseline-created': 0,
  drift: 1,
  'missing-baseline': 1,
  'unsafe-drift': 2,
  error: 3,
};

async function watchNotify(server, from, to, result, { webhook, noNotify }) {
  const title = `tooldrift: ${server} ${from} → ${to}`;
  const body = result?.diff
    ? `${result.diff.summary.total} finding(s): ${result.diff.findings[0]?.title ?? ''}`
    : (result?.error ?? '');
  console.error(`[watch] ALERT ${title}${body ? ` — ${body}` : ''}`);
  if (!noNotify) {
    try {
      const { spawn } = await import('node:child_process');
      const child = spawn('notify-send', [title, body], { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    } catch {}
  }
  if (webhook) {
    try {
      await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'drift-transition',
          ts: new Date().toISOString(),
          server,
          from,
          to,
          summary: result?.diff?.summary ?? null,
          findings: result?.diff?.findings ?? [],
          error: result?.error ?? null,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      console.error(`[watch] webhook delivery failed: ${err.message}`);
    }
  }
}

async function watchCommand(args) {
  const opts = parseBatchFlags(args, COMMAND_HELP.watch);
  if (opts.help) return 0;

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const sleepInterruptible = async (ms) => {
    const started = Date.now();
    while (!stopping && Date.now() - started < ms) {
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  let ticks = 0;
  let alerts = 0;
  let previous = null;
  console.error(
    `[watch] polling every ${opts.intervalSeconds}s (Ctrl-C to stop)${opts.webhook ? `, webhook ${opts.webhook}` : ''}`,
  );

  try {
    while (!stopping) {
      ticks++;
      let outcome;
      try {
        outcome = await executeCheckConfig(opts);
      } catch (err) {
        console.error(`[watch] tick ${ticks} failed: ${err.message}`);
        if (opts.once) return 2;
        await sleepInterruptible(opts.intervalSeconds * 1000);
        continue;
      }
      const { results, effectiveFailOn, sawCaptureError, sawMissingBaseline } = outcome;
      const statuses = results.map((r) => `${r.name}=${r.status}`).join(' ');
      console.error(`[watch] tick ${ticks} ${new Date().toISOString()} ${statuses}`);

      if (previous) {
        for (const r of results) {
          const before = previous.get(r.name);
          if (before === undefined || before === r.status) continue;
          const rankBefore = WATCH_STATUS_RANK[before] ?? 0;
          const rankNow = WATCH_STATUS_RANK[r.status] ?? 0;
          if (rankNow > rankBefore && rankNow >= 1) {
            alerts++;
            await watchNotify(r.name, before, r.status, r, opts);
          }
        }
      }
      previous = new Map(results.map((r) => [r.name, r.status]));

      if (opts.once) {
        if (sawCaptureError) return 2;
        if (sawMissingBaseline) return 1;
        return results.some((r) => r.diff && exitCodeFor(r.diff, effectiveFailOn) === 1) ? 1 : 0;
      }
      await sleepInterruptible(opts.intervalSeconds * 1000);
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
  console.error(`[watch] stopped after ${ticks} tick(s), ${alerts} alert(s)`);
  return 0;
}

async function historyCommand(args) {
  let journalPath = DEFAULT_JOURNAL_PATH;
  let format = 'text';
  let limit = null;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.history);
      return 0;
    } else if (arg === '--journal') {
      journalPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--format') {
      format = takeValue(args, i, arg);
      i++;
      if (!['text', 'json'].includes(format)) throw new Error(`invalid --format "${format}" (expected text|json)`);
    } else if (arg === '--limit') {
      limit = Number(takeValue(args, i, arg));
      i++;
      if (!Number.isInteger(limit) || limit <= 0) throw new Error('--limit must be a positive integer');
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional[0]) journalPath = positional[0];

  const entries = await readJournal(journalPath);
  const shown = limit ? entries.slice(-limit) : entries;
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify({ journal: journalPath, entries: shown }, null, 2)}\n`);
  } else {
    process.stdout.write(renderHistoryText(shown));
  }
  return 0;
}

async function keygenCommand(args) {
  let outDir = '.tooldrift/keys';
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.keygen);
      return 0;
    } else if (arg === '--out-dir') {
      outDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--force') {
      force = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  const { join: pathJoin } = await import('node:path');
  const keyPath = pathJoin(outDir, 'tooldrift.key');
  if (!force) {
    try {
      await readFile(keyPath, 'utf8');
      throw new Error(`signing key already exists at ${keyPath} (pass --force to overwrite — this invalidates signatures made with the old key)`);
    } catch (err) {
      if (err.message.includes('already exists')) throw err;
      // missing file is the expected path
    }
  }
  const { keyPath: kp, pubPath, fingerprint } = await generateSigningKeys(outDir);
  console.error(`tooldrift: wrote ${kp} (keep private, mode 600)`);
  console.error(`tooldrift: wrote ${pubPath} (share freely)`);
  console.error(`tooldrift: public key fingerprint ${fingerprint.slice(0, 16)}…`);
  return 0;
}

async function signCommand(args) {
  let baseline = null;
  let keyPath = null;
  let out = null;
  let logPath = null;
  let noLog = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.sign);
      return 0;
    } else if (arg === '--baseline') {
      baseline = takeValue(args, i, arg);
      i++;
    } else if (arg === '--key') {
      keyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--log') {
      logPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--no-log') {
      noLog = true;
    } else if (arg === '--out') {
      out = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else if (!baseline) {
      baseline = arg;
    }
  }
  if (!baseline) throw new Error('sign requires --baseline <snapshot.json>');
  if (!keyPath) throw new Error('sign requires --key <private-key.pem> (create one with `tooldrift keygen`)');
  const snapshot = await loadSnapshotFile(baseline);
  const privatePem = await readPrivateKey(keyPath);
  const sigObj = signSnapshot(snapshot, privatePem);
  const dest = out ?? `${baseline}.sig`;
  await saveSignatureFile(dest, sigObj);
  if (!noLog) {
    const { dirname: pathDirname } = await import('node:path');
    await appendTransparencySafe(logPath ?? join(pathDirname(baseline), 'transparency.jsonl'), {
      kind: 'sign',
      subject: baseline,
      surfaceHash: sigObj.surfaceHash,
      contentHash: sigObj.contentHash,
      fingerprint: sigObj.fingerprint,
    });
  }
  console.error(`tooldrift: signed ${baseline} -> ${dest} (fingerprint ${String(sigObj.fingerprint).slice(0, 16)}…)`);
  return 0;
}

async function verifyCommand(args) {
  let baseline = null;
  let publicKeyPath = null;
  let sigPath = null;
  let logPath = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.verify);
      return 0;
    } else if (arg === '--baseline') {
      baseline = takeValue(args, i, arg);
      i++;
    } else if (arg === '--public-key') {
      publicKeyPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--sig') {
      sigPath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--log') {
      logPath = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else if (!baseline) {
      baseline = arg;
    }
  }

  let exit = 0;

  if (logPath) {
    const entries = await readLogEntries(logPath);
    const chain = verifyChain(entries);
    if (chain.ok) {
      process.stdout.write(`tooldrift: transparency log valid: ${chain.checked} entr${chain.checked === 1 ? 'y' : 'ies'} (${logPath})\n`);
    } else {
      exit = 1;
      for (const f of chain.failures) console.error(`tooldrift: log entry ${f.index + 1}: ${f.reason}`);
    }
    if (!baseline && !publicKeyPath) return exit;
  }

  if (!baseline) throw new Error('verify requires --baseline <snapshot.json> (or --log <transparency.jsonl>)');
  if (!publicKeyPath) throw new Error('verify requires --public-key <public-key.pem>');
  const snapshot = await loadSnapshotFile(baseline);
  const sigObj = await loadSignatureFile(sigPath ?? `${baseline}.sig`);
  const publicPem = await readPublicKey(publicKeyPath);
  const result = verifySnapshotSignature(snapshot, sigObj, publicPem);
  if (!result.ok) {
    console.error(`tooldrift: signature INVALID for ${baseline}: ${result.reason}`);
    return 1;
  }
  process.stdout.write(`tooldrift: signature valid for ${baseline} (fingerprint ${String(sigObj.fingerprint).slice(0, 16)}…)\n`);
  return exit;
}

async function verifyLogCommand(args) {
  let logPath = DEFAULT_LOG_PATH;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP['verify-log']);
      return 0;
    } else if (arg === '--log') {
      logPath = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      logPath = arg;
    }
  }
  const entries = await readLogEntries(logPath);
  const chain = verifyChain(entries);
  if (!chain.ok) {
    for (const f of chain.failures) console.error(`tooldrift: log entry ${f.index + 1}: ${f.reason}`);
    console.error(`tooldrift: transparency log INVALID: ${chain.failures.length} failure(s) in ${logPath}`);
    return 1;
  }
  process.stdout.write(`tooldrift: transparency log valid: ${chain.checked} entr${chain.checked === 1 ? 'y' : 'ies'} (${logPath})\n`);
  return 0;
}

async function doctorCommand(args) {
  let baselinesDir = '.tooldrift';
  let fromConfig = null;
  let journalPath = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(COMMAND_HELP.doctor);
      return 0;
    } else if (arg === '--baselines') {
      baselinesDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--from-config') {
      fromConfig = takeValue(args, i, arg);
      i++;
    } else if (arg === '--journal') {
      journalPath = takeValue(args, i, arg);
      i++;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  journalPath = journalPath ?? join(baselinesDir, 'journal.jsonl');

  const checks = [];
  const add = (status, label, detail) => checks.push({ status, label, detail });

  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 20 ? 'pass' : 'fail', 'node', `v${process.versions.node} (requires >= 20)`);

  if (fromConfig) {
    try {
      const parsed = await loadAgentConfigFile(fromConfig);
      add('pass', 'agent config', `${fromConfig}: ${parsed.servers.length} server(s) [${parsed.format}]`);
    } catch (err) {
      add('fail', 'agent config', `${fromConfig}: ${err.message}`);
    }
  } else {
    const discovered = await discoverAgentConfigs();
    if (discovered.found.length > 0) {
      const summary = discovered.found.map((f) => `${f.label} (${f.servers.length})`).join(', ');
      add('pass', 'agent configs', `found ${discovered.found.length}: ${summary}`);
    } else {
      add('warn', 'agent configs', `none found in ${discovered.candidates.length} searched locations`);
    }
    for (const skip of discovered.skipped) add('warn', 'config skipped', `${skip.path}: ${skip.reason}`);
  }

  const { readdir } = await import('node:fs/promises');
  try {
    const files = (await readdir(baselinesDir)).filter((f) => f.endsWith('.json'));
    let valid = 0;
    const corrupt = [];
    for (const f of files) {
      try {
        await loadSnapshotFile(join(baselinesDir, f));
        valid++;
      } catch (err) {
        corrupt.push(`${f}: ${err.message}`);
      }
    }
    if (corrupt.length === 0 && valid > 0) add('pass', 'baselines', `${valid} valid snapshot(s) in ${baselinesDir}`);
    else if (valid === 0 && files.length === 0) add('warn', 'baselines', `no snapshots in ${baselinesDir} yet (run snapshot/snapshot-config)`);
    else add('fail', 'baselines', `${valid} valid, ${corrupt.length} corrupt: ${corrupt.join('; ')}`);
  } catch {
    add('warn', 'baselines', `directory ${baselinesDir} does not exist yet`);
  }

  try {
    const entries = await readJournal(journalPath);
    add('pass', 'journal', `${journalPath}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);
  } catch (err) {
    if (err.message.includes('cannot read journal')) add('warn', 'journal', `no journal at ${journalPath} yet`);
    else add('fail', 'journal', err.message);
  }

  const pubPath = join(baselinesDir, 'keys', 'tooldrift.pub');
  try {
    const pem = await readPublicKey(pubPath);
    const { publicKeyFingerprint } = await import('./signing.js');
    add('pass', 'signing', `public key at ${pubPath} (fingerprint ${publicKeyFingerprint(pem).slice(0, 16)}…)`);
  } catch {
    add('warn', 'signing', `no signing key in ${join(baselinesDir, 'keys')} (run: tooldrift keygen)`);
  }

  const marker = { pass: '[ok]  ', warn: '[warn]', fail: '[FAIL]' };
  const lines = ['tooldrift doctor', ''];
  for (const c of checks) lines.push(`${marker[c.status]} ${c.label}: ${c.detail}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}

async function completionsCommand(args) {
  const shell = args.find((a) => !a.startsWith('--')) ?? 'bash';
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(COMMAND_HELP.completions);
    return 0;
  }
  const { completionsFor } = await import('./completions.js');
  process.stdout.write(completionsFor(shell));
  return 0;
}

export async function main(argv) {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      process.stdout.write(HELP);
      return 0;
    }
    const [command, ...rest] = argv;
    switch (command) {
      case 'snapshot':
        return await snapshotCommand(rest);
      case 'diff':
        return await diffCommand(rest);
      case 'check':
        return await checkCommand(rest);
      case 'accept':
        return await acceptCommand(rest);
      case 'policy':
        return await policyCommand(rest);
      case 'import-canary':
        return await importCanaryCommand(rest);
      case 'render':
        return await renderCommand(rest);
      case 'check-config':
        return await checkConfigCommand(rest);
      case 'snapshot-config':
        return await snapshotConfigCommand(rest);
      case 'history':
        return await historyCommand(rest);
      case 'watch':
        return await watchCommand(rest);
      case 'verify':
        return await verifyCommand(rest);
      case 'keygen':
        return await keygenCommand(rest);
      case 'sign':
        return await signCommand(rest);
      case 'verify-log':
        return await verifyLogCommand(rest);
      case 'doctor':
        return await doctorCommand(rest);
      case 'completions':
        return await completionsCommand(rest);
      default:
        throw new Error(`unknown command "${command}" (expected snapshot, diff, check, check-config, snapshot-config, accept, policy, render, import-canary, history, watch, keygen, sign, verify, doctor, or completions)`);
    }
  } catch (err) {
    console.error(`tooldrift: error: ${err.message}`);
    return 2;
  }
}
