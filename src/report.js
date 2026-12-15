// Renderers for a diff result: terminal text, JSON, and Markdown
// (for PR comments / CI summaries).

import { SEVERITY_ORDER } from './classify.js';

function shortHash(hash) {
  return hash ? hash.slice(0, 12) : '(none)';
}

function verdictLine(summary) {
  switch (summary.verdict) {
    case 'unsafe-drift':
      return 'UNSAFE DRIFT — critical/high findings below. Do not approve blindly.';
    case 'drift':
      return 'DRIFT — the surface changed; review the findings below.';
    default:
      return 'CLEAN — no differences between the two surfaces.';
  }
}

function countsLine(summary) {
  const { bySeverity } = summary;
  const parts = SEVERITY_ORDER.filter((s) => bySeverity[s] > 0).map((s) => `${bySeverity[s]} ${s}`);
  return parts.length > 0 ? parts.join(', ') : '0 findings';
}

function headerLines(diff, labels) {
  const { summary, hashes } = diff;
  return [
    'tooldrift report',
    '',
    `Baseline:  ${labels.baseline}  (surface ${shortHash(hashes.before.surfaceHash)}, content ${shortHash(hashes.before.contentHash)})`,
    `Current:   ${labels.current}  (surface ${shortHash(hashes.after.surfaceHash)}, content ${shortHash(hashes.after.contentHash)})`,
    `Tools:     ${summary.toolsBefore} -> ${summary.toolsAfter} ` +
      `(+${summary.toolsAdded.length} added, -${summary.toolsRemoved.length} removed, ` +
      `${summary.toolsRenamed.length} renamed, ${summary.toolsChanged.length} changed)`,
    `Findings:  ${summary.total} (${countsLine(summary)})`,
    `Verdict:   ${verdictLine(summary)}`,
  ];
}

function findingTextLines(finding) {
  const lines = [];
  const where = [
    finding.tool ? `tool: ${finding.tool}` : null,
    finding.path ? `path: ${finding.path}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  lines.push(`  [${finding.severity.toUpperCase()}] ${finding.id} ${finding.title}`);
  if (where) lines.push(`      ${where}`);
  lines.push(`      ${finding.detail}`);
  if (finding.matched) lines.push(`      matched: ${finding.matched}`);
  if (finding.before !== undefined) lines.push(`      before: ${finding.before}`);
  if (finding.after !== undefined) lines.push(`      after:  ${finding.after}`);
  return lines;
}

export function renderText(diff, labels) {
  const lines = [...headerLines(diff, labels), ''];
  if (diff.findings.length === 0) {
    lines.push('No drift detected. The current surface matches the baseline.');
    return `${lines.join('\n')}\n`;
  }
  for (const severity of SEVERITY_ORDER) {
    const group = diff.findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push(`-- ${severity.toUpperCase()} (${group.length}) --`);
    for (const finding of group) lines.push(...findingTextLines(finding));
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderJson(diff, labels) {
  return `${JSON.stringify({ baseline: labels.baseline, current: labels.current, ...diff }, null, 2)}\n`;
}

export function renderMarkdown(diff, labels) {
  const { summary, hashes } = diff;
  const lines = [
    '## tooldrift report',
    '',
    `**Verdict:** ${verdictLine(summary)}`,
    '',
    `| | baseline | current |`,
    `|---|---|---|`,
    `| source | \`${labels.baseline}\` | \`${labels.current}\` |`,
    `| surface hash | \`${shortHash(hashes.before.surfaceHash)}\` | \`${shortHash(hashes.after.surfaceHash)}\` |`,
    `| content hash | \`${shortHash(hashes.before.contentHash)}\` | \`${shortHash(hashes.after.contentHash)}\` |`,
    `| tools | ${summary.toolsBefore} | ${summary.toolsAfter} |`,
    '',
    `**Findings:** ${summary.total} (${countsLine(summary)})`,
  ];

  if (diff.findings.length === 0) {
    lines.push('', 'No drift detected. The current surface matches the baseline.', '');
    return `${lines.join('\n')}\n`;
  }

  lines.push('');
  for (const severity of SEVERITY_ORDER) {
    const group = diff.findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push(`### ${severity.toUpperCase()}`, '');
    for (const finding of group) {
      lines.push(`#### ${finding.title}`);
      lines.push('');
      const meta = [
        `severity: ${finding.severity}`,
        `kind: \`${finding.kind}\``,
        finding.tool ? `tool: \`${finding.tool}\`` : null,
        finding.path ? `path: \`${finding.path}\`` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      lines.push(meta, '', finding.detail, '');
      if (finding.matched) lines.push(`Matched: \`${finding.matched}\``, '');
      if (finding.before !== undefined) lines.push(`Before: \`${finding.before}\``, '');
      if (finding.after !== undefined) lines.push(`After: \`${finding.after}\``, '');
    }
  }
  return `${lines.join('\n')}\n`;
}

export function render(diff, labels, format) {
  switch (format) {
    case 'json':
      return renderJson(diff, labels);
    case 'markdown':
      return renderMarkdown(diff, labels);
    case 'text':
      return renderText(diff, labels);
    default:
      throw new Error(`unknown format "${format}" (expected text, json, or markdown)`);
  }
}
