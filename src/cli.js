// tooldrift CLI.
//
//   tooldrift snapshot --out baseline.json -- <server command...>
//   tooldrift snapshot --from tools-list.json --out baseline.json
//   tooldrift diff baseline.json current.json [--format text|json|markdown]
//   tooldrift check --baseline baseline.json -- <server command...>
//
// Exit codes: 0 = no findings at/above --fail-on, 1 = findings, 2 = error.
// An unreachable server is an error, never a clean result.

import { writeFile } from 'node:fs/promises';
import { SEVERITY_RANK, severityRank } from './classify.js';
import { diffSnapshots } from './diff.js';
import { captureSnapshot } from './mcp-client.js';
import { render } from './report.js';
import { loadSnapshotFile, saveSnapshot } from './snapshot.js';

const FORMATS = ['text', 'json', 'markdown'];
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

Options (diff/check):
  --format <text|json|markdown>   Report format (default: text)
  --fail-on <severity>            Exit 1 at/above this severity:
                                  critical|high|medium|low|info|any|never (default: high)
  --out <file>                    Write the report to a file instead of stdout

Options (snapshot/check):
  --timeout <ms>                  Server handshake timeout (default: 20000)
  --env KEY=VALUE                 Environment variable for the server (repeatable)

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

Options:
  --out <file>       Write the snapshot here (default: stdout)
  --from <file>      Ingest a tools/list JSON file instead of running a server
  --timeout <ms>     Server handshake timeout (default: 20000)
  --env KEY=VALUE    Environment variable for the server (repeatable)
`,
  diff: `tooldrift diff — explain what changed between two snapshots

Usage:
  tooldrift diff <baseline.json> <current.json> [options]
  tooldrift diff --baseline <file> --current <file> [options]

Either file may be a tooldrift snapshot or a raw tools/list response.

Options:
  --format <text|json|markdown>  (default: text)
  --fail-on <severity>           critical|high|medium|low|info|any|never (default: high)
  --out <file>                   Write the report to a file instead of stdout
`,
  check: `tooldrift check — capture a live server and diff it against a baseline

Usage:
  tooldrift check --baseline <file> -- <server command...>

Options:
  --format <text|json|markdown>  (default: text)
  --fail-on <severity>           critical|high|medium|low|info|any|never (default: high)
  --out <file>                   Write the report to a file instead of stdout
  --timeout <ms>                 Server handshake timeout (default: 20000)
  --env KEY=VALUE                Environment variable for the server (repeatable)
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

async function snapshotCommand(args) {
  let out = null;
  let from = null;
  let timeoutMs = 20_000;
  const env = {};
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

  if (from && serverCmd.length > 0) throw new Error('use either --from <file> or a server command, not both');

  let snapshot;
  if (from) {
    snapshot = await loadSnapshotFile(from);
  } else if (serverCmd.length > 0) {
    snapshot = await captureSnapshot(serverCmd[0], serverCmd.slice(1), { timeoutMs, env });
  } else {
    throw new Error('snapshot requires --from <file> or a server command after --');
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
  let failOn = 'high';
  let out = null;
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
  const diff = diffSnapshots(before, after);
  await emitReport(render(diff, { baseline, current }, format), out);
  return exitCodeFor(diff, failOn);
}

async function checkCommand(args) {
  let baseline = null;
  let format = 'text';
  let failOn = 'high';
  let out = null;
  let timeoutMs = 20_000;
  const env = {};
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
  if (serverCmd.length === 0) throw new Error('check requires a server command after --');

  const before = await loadSnapshotFile(baseline);
  const after = await captureSnapshot(serverCmd[0], serverCmd.slice(1), { timeoutMs, env });
  const diff = diffSnapshots(before, after);
  await emitReport(
    render(diff, { baseline, current: serverCmd.join(' ') }, format),
    out,
  );
  return exitCodeFor(diff, failOn);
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
      case 'verify':
        // Friendly alias behaviour is deliberately NOT provided: verify
        // implies a yes/no hash check, which is canary's job. Point there.
        throw new Error(
          '"verify" is not a tooldrift command — for a binary surface-hash check use `canary verify`; `tooldrift check` explains the drift semantically',
        );
      default:
        throw new Error(`unknown command "${command}" (expected snapshot, diff, or check)`);
    }
  } catch (err) {
    console.error(`tooldrift: error: ${err.message}`);
    return 2;
  }
}
