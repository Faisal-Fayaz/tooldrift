// Suite integrations: canary (trust verdicts) → tooldrift (drift) → toolwall
// (runtime enforcement). This module is the seams between the three.
//
//   snapshotFromCanaryReport  — seed a tooldrift baseline from a canary
//                               surface dump.
//   generateToolwallPolicy    — turn drift findings into a toolwall policy
//                               that denies/asks on the offending tools.

import { severityRank } from './classify.js';
import { normalizeSnapshot } from './snapshot.js';

/**
 * Convert a canary surface-bearing JSON document into a tooldrift snapshot.
 *
 * Accepts: a canary `Surface` object ({server, tools, prompts}), a document
 * embedding one under `surface`, or any {server, tools[, prompts]} object.
 *
 * Note: canary's `report.json` deliberately does NOT embed the tool surface
 * (only counts + hashes + findings), so a bare report cannot seed a
 * baseline — the error says so rather than fabricating tools.
 */
export function snapshotFromCanaryReport(raw, source = '<canary document>') {
  const candidates = [];
  if (Array.isArray(raw?.surface?.tools)) candidates.push(raw.surface);
  if (Array.isArray(raw?.tools)) candidates.push(raw);
  if (Array.isArray(raw?.result?.tools)) candidates.push(raw.result);

  if (candidates.length === 0) {
    const isCanaryReport = raw?.tool === 'canary' || typeof raw?.surfaceHash === 'string';
    throw new Error(
      isCanaryReport
        ? `${source} is a canary report, which does not embed the tool surface itself (only hashes and findings). ` +
            'Capture a baseline directly with `tooldrift snapshot`, or pass a canary surface dump ({server, tools, prompts}).'
        : `${source} does not contain a tool surface (expected {server, tools} or {surface: {server, tools}})`,
    );
  }

  try {
    return normalizeSnapshot(candidates[0]);
  } catch (err) {
    throw new Error(`cannot import ${source}: ${err.message}`);
  }
}

function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'tool';
}

/** Every form agents use to name a tool, so policies match without edits. */
export function toolNameForms(name, serverName) {
  const forms = [name];
  if (serverName) {
    forms.push(`mcp__${serverName}__${name}`, `${serverName}__${name}`);
  }
  return [...new Set(forms)];
}

/**
 * Generate a toolwall policy (toolwall's declarative format) from a diff.
 *
 *   critical finding on a tool        -> deny  (never run it until reviewed)
 *   high finding on a tool            -> ask   (human approves each call)
 *   medium and below                  -> no rule (review the report, don't gate)
 *
 * Rule names are namespaced `tooldrift-*` so they layer over toolwall's
 * built-ins by name without clobbering anything (same convention as canary).
 */
export function generateToolwallPolicy(diff, { before, after } = {}) {
  const serverName = after?.server?.name ?? before?.server?.name ?? null;
  const byTool = new Map();

  for (const finding of diff.findings ?? []) {
    if (!finding.tool) continue; // prompt/server findings are not callable tools
    if (!byTool.has(finding.tool)) byTool.set(finding.tool, { worst: finding.severity, reasons: [] });
    const entry = byTool.get(finding.tool);
    if (severityRank(finding.severity) < severityRank(entry.worst)) entry.worst = finding.severity;
    entry.reasons.push(finding.title);
  }

  const rules = [];
  for (const [tool, entry] of [...byTool.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rank = severityRank(entry.worst);
    const isCritical = rank === severityRank('critical');
    const isHigh = rank === severityRank('high');
    if (!isCritical && !isHigh) continue;
    const effect = isCritical ? 'deny' : 'ask';
    rules.push({
      name: `tooldrift-${effect}-${slugify(tool)}`,
      effect,
      tools: toolNameForms(tool, serverName),
      reason: `tooldrift: ${entry.worst} drift on ${tool} (${entry.reasons[0]})`,
    });
  }

  rules.sort((a, b) => (a.effect === b.effect ? a.name.localeCompare(b.name) : a.effect === 'deny' ? -1 : 1));
  return { rules };
}
