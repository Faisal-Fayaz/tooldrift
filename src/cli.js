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
import { SEVERITY_RANK, severityRank } from './classify.js';
import { applySuppressions, loadConfigForDiff } from './config.js';
import { diffSnapshots } from './diff.js';
import { generateToolwallPolicy, snapshotFromCanaryReport } from './integrations.js';
import { captureSnapshot } from './mcp-client.js';
import { captureSnapshotRemote } from './remote-client.js';
import { render } from './report.js';
import { loadSnapshotFile, normalizeSnapshot, saveSnapshot } from './snapshot.js';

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

Options (diff/check):
  --format <text|json|markdown|sarif>  Report format (default: text)
  --fail-on <severity>            Exit 1 at/above this severity:
                                  critical|high|medium|low|info|any|never (default: high)
  --out <file>                    Write the report to a file instead of stdout
  --config <file>                 Suppressions config (default: .tooldriftrc.json if present)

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
    } else if (arg === '--config') {
      configPath = takeValue(args, i, arg);
      i++;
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
  const after = await captureFromSource({ serverCmd, url, headers, transport, timeoutMs, env });
  const { diff, config } = await withSuppressions(diffSnapshots(before, after), configPath);
  const effectiveFailOn = failOn ?? config?.failOn ?? 'high';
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
      case 'verify':
        // Friendly alias behaviour is deliberately NOT provided: verify
        // implies a yes/no hash check, which is canary's job. Point there.
        throw new Error(
          '"verify" is not a tooldrift command — for a binary surface-hash check use `canary verify`; `tooldrift check` explains the drift semantically',
        );
      default:
        throw new Error(`unknown command "${command}" (expected snapshot, diff, check, accept, policy, render, or import-canary)`);
    }
  } catch (err) {
    console.error(`tooldrift: error: ${err.message}`);
    return 2;
  }
}
