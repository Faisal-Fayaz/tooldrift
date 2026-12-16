// Suppression config (`.tooldriftrc.json`).
//
// A drift report nobody can silence is a report nobody runs for long. Each
// entry in `ignore` suppresses findings matching *all* of its fields.
// String fields support a trailing `*` wildcard for prefix matching:
//
//   {
//     "ignore": [
//       { "kind": "schema.default-changed", "reason": "defaults are reviewed in the PR" },
//       { "tool": "legacy_tool", "path": "description*", "reason": "vendor prose, tracked upstream" },
//       { "kind": "tool.added", "tool": "beta_tool", "reason": "expected; not yet enabled in our client" }
//     ]
//   }
//
// Suppressed findings are not hidden: they ride along in JSON/SARIF output
// under `suppressedFindings` with the matching rule and reason, and counts
// are reported. They simply do not affect the verdict or exit code.

import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SEVERITY_RANK } from './classify.js';

export const DEFAULT_CONFIG_NAMES = ['.tooldriftrc.json', '.tooldriftrc'];
const FAIL_ON_VALUES = ['critical', 'high', 'medium', 'low', 'info', 'any', 'never'];
const MATCH_FIELDS = ['kind', 'tool', 'path', 'id', 'severity', 'subject'];

function matchesValue(pattern, value) {
  if (pattern === undefined) return true;
  const actual = value === undefined || value === null ? '' : String(value);
  const expected = String(pattern);
  if (expected.endsWith('*')) return actual.startsWith(expected.slice(0, -1));
  return actual === expected;
}

export function matchesIgnore(entry, finding) {
  return MATCH_FIELDS.every((field) => matchesValue(entry[field], finding[field]));
}

export function normalizeConfig(raw, source = '<config>') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`config ${source} must be a JSON object`);
  }
  const ignoreRaw = raw.ignore ?? [];
  if (!Array.isArray(ignoreRaw)) throw new Error(`config ${source}: "ignore" must be an array`);
  const ignore = ignoreRaw.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`config ${source}: ignore[${i}] must be an object`);
    }
    const hasMatcher = MATCH_FIELDS.some((f) => entry[f] !== undefined);
    if (!hasMatcher) {
      throw new Error(
        `config ${source}: ignore[${i}] has no matcher fields (expected at least one of ${MATCH_FIELDS.join(', ')})`,
      );
    }
    const normalized = {};
    for (const field of MATCH_FIELDS) if (entry[field] !== undefined) normalized[field] = entry[field];
    if (entry.reason !== undefined) normalized.reason = String(entry.reason);
    return normalized;
  });

  let failOn;
  if (raw.failOn !== undefined) {
    if (!FAIL_ON_VALUES.includes(raw.failOn)) {
      throw new Error(`config ${source}: invalid "failOn" "${raw.failOn}" (expected one of ${FAIL_ON_VALUES.join('|')})`);
    }
    failOn = raw.failOn;
  }
  return { ignore, failOn, source };
}

export async function loadConfigFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read config ${path}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse config ${path} as JSON: ${err.message}`);
  }
  return normalizeConfig(parsed, path);
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Explicit --config wins; otherwise look for .tooldriftrc(.json) in cwd. */
export async function loadConfigForDiff(explicitPath, cwd = process.cwd()) {
  if (explicitPath) return loadConfigFile(explicitPath);
  for (const name of DEFAULT_CONFIG_NAMES) {
    const candidate = join(cwd, name);
    if (await fileExists(candidate)) return loadConfigFile(candidate);
  }
  return null;
}

/**
 * Partition a diff's findings into active vs suppressed, recomputing the
 * summary (counts, verdict) from the active set only. Returns a new diff
 * object; the input is not mutated.
 */
export function applySuppressions(diff, config) {
  if (!config || config.ignore.length === 0) {
    return { ...diff, suppressedFindings: [] };
  }
  const active = [];
  const suppressedFindings = [];
  for (const finding of diff.findings) {
    const rule = config.ignore.find((entry) => matchesIgnore(entry, finding));
    if (rule) suppressedFindings.push({ ...finding, suppressedBy: rule });
    else active.push(finding);
  }
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of active) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  const verdict =
    bySeverity.critical + bySeverity.high > 0 ? 'unsafe-drift' : active.length > 0 ? 'drift' : 'clean';
  return {
    ...diff,
    findings: active,
    suppressedFindings,
    summary: {
      ...diff.summary,
      verdict,
      total: active.length,
      bySeverity,
      suppressed: suppressedFindings.length,
    },
  };
}

export function severityMeets(findingSeverity, failOn) {
  if (failOn === 'never') return false;
  const threshold = failOn === 'any' ? SEVERITY_RANK.info : SEVERITY_RANK[failOn];
  return SEVERITY_RANK[findingSeverity] <= threshold;
}
