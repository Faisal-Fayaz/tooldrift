#!/usr/bin/env node
// Generate the public drift dashboard (static HTML) from the corpus.
//
//   node scripts/dashboard.mjs --out site [--corpus-report corpus-report.md]
//
// Reads corpus/servers.json + committed baselines in corpus/snapshots/.
// If a corpus check report is supplied, each card also shows the verdict of
// the most recent live capture vs that baseline. Deployed weekly by
// .github/workflows/pages.yml.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshotFile } from '../src/snapshot.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = { out: join(root, 'site'), corpusReport: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') opts.out = argv[++i];
    else if (argv[i] === '--corpus-report') opts.corpusReport = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') opts.help = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return opts;
}

function esc(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function parseVerdicts(reportText) {
  const verdicts = new Map();
  if (!reportText) return verdicts;
  const VERDICT_MAP = { CLEAN: 'clean', DRIFT: 'drift', 'UNSAFE DRIFT': 'unsafe-drift' };
  let current = null;
  for (const line of reportText.split(/\r?\n/)) {
    const heading = line.match(/^# corpus: (.+)$/);
    if (heading) current = heading[1].trim();
    const verdict = line.match(/^Verdict:\s+(UNSAFE DRIFT|CLEAN|DRIFT)\b/);
    if (verdict && current) verdicts.set(current, VERDICT_MAP[verdict[1]]);
    else if (/^(CAPTURE ERROR|BASELINE ERROR):/.test(line) && current) verdicts.set(current, 'ERROR');
  }
  return verdicts;
}

const CSS = `
  :root { color-scheme: dark; }
  body { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0d1117; color: #e6edf3; }
  header { padding: 40px 24px 8px; max-width: 1080px; margin: 0 auto; }
  h1 { font-size: 28px; margin: 0 0 8px; }
  .sub { color: #8b949e; max-width: 720px; line-height: 1.5; }
  main { max-width: 1080px; margin: 0 auto; padding: 24px; display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
  .card { border: 1px solid #30363d; border-radius: 10px; padding: 18px; background: #161b22; }
  .card h2 { margin: 0 0 4px; font-size: 16px; }
  .pkg { color: #8b949e; font-size: 12px; margin-bottom: 12px; word-break: break-all; }
  .counts { display: flex; gap: 16px; margin: 12px 0; }
  .count b { font-size: 22px; display: block; }
  .count span { color: #8b949e; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }
  .meta { color: #8b949e; font-size: 12px; line-height: 1.7; word-break: break-all; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .badge-clean { background: #17351f; color: #3fb950; }
  .badge-drift { background: #3a2d10; color: #d29922; }
  .badge-unsafe-drift { background: #3d1a16; color: #ff7b72; }
  .badge-baseline, .badge-ERROR { background: #21262d; color: #8b949e; }
  footer { max-width: 1080px; margin: 0 auto; padding: 8px 24px 40px; color: #8b949e; font-size: 13px; line-height: 1.7; }
  a { color: #58a6ff; }
`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('usage: node scripts/dashboard.mjs [--out <dir>] [--corpus-report <file>]\n');
    return 0;
  }

  const manifest = JSON.parse(await readFile(join(root, 'corpus', 'servers.json'), 'utf8'));
  let reportText = null;
  if (opts.corpusReport) {
    try {
      reportText = await readFile(opts.corpusReport, 'utf8');
    } catch {
      reportText = null;
    }
  }
  const verdicts = parseVerdicts(reportText);

  const cards = [];
  const data = [];
  for (const entry of manifest.servers) {
    let snapshot = null;
    try {
      snapshot = await loadSnapshotFile(join(root, 'corpus', 'snapshots', `${entry.name}.json`));
    } catch {
      snapshot = null;
    }
    const verdict = verdicts.get(entry.name) ?? 'baseline';
    const row = {
      name: entry.name,
      package: entry.package ?? entry.command?.join(' ') ?? '',
      server: snapshot?.server ?? null,
      capturedAt: snapshot?.capturedAt ?? null,
      tools: snapshot?.tools?.length ?? 0,
      prompts: snapshot?.prompts?.length ?? 0,
      resources: snapshot?.resources?.length ?? 0,
      surfaceHash: snapshot?.surfaceHash ?? null,
      contentHash: snapshot?.contentHash ?? null,
      verdict,
    };
    data.push(row);
    cards.push(`
      <section class="card">
        <h2>${esc(row.name)}</h2>
        <div class="pkg">${esc(row.package)}</div>
        <span class="badge badge-${esc(verdict)}">${esc(verdict === 'baseline' ? 'baseline only' : verdict.replace('-', ' '))}</span>
        <div class="counts">
          <div class="count"><b>${row.tools}</b><span>tools</span></div>
          <div class="count"><b>${row.prompts}</b><span>prompts</span></div>
          <div class="count"><b>${row.resources}</b><span>resources</span></div>
        </div>
        <div class="meta">
          server: ${esc(row.server?.name ?? '—')} ${esc(row.server?.version ?? '')}<br>
          captured: ${esc(row.capturedAt ?? '—')}<br>
          surface: ${esc(String(row.surfaceHash).slice(0, 16))}…<br>
          content: ${esc(String(row.contentHash).slice(0, 16))}…
        </div>
      </section>`);
  }

  const checked = reportText ? 'latest live check shown per card' : 'baselines only (run corpus check for live verdicts)';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tooldrift corpus — MCP drift watch</title>
<style>${CSS}</style>
</head>
<body>
<header>
  <h1>tooldrift corpus — MCP drift watch</h1>
  <p class="sub">Well-known MCP servers, captured and baselined by
  <a href="https://github.com/Faisal-Fayaz/tooldrift">tooldrift</a>.
  Each week the live upstream surface is re-captured and diffed against the
  committed baseline; the badge shows the latest verdict (${esc(checked)}).
  Generated ${esc(new Date().toISOString())}.</p>
</header>
<main>${cards.join('\n')}</main>
<footer>
  <p>Snapshot your own servers before you trust an update:
  <code>npm install -g tooldrift</code> · <code>tooldrift snapshot --out baseline.json -- npx -y some-server</code></p>
  <p><a href="https://github.com/Faisal-Fayaz/tooldrift">github.com/Faisal-Fayaz/tooldrift</a> · MIT</p>
</footer>
</body>
</html>
`;

  await mkdir(opts.out, { recursive: true });
  await writeFile(join(opts.out, 'index.html'), html, 'utf8');
  await writeFile(join(opts.out, 'data.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), servers: data }, null, 2)}\n`, 'utf8');
  process.stdout.write(`dashboard: wrote ${join(opts.out, 'index.html')} (${data.length} servers)\n`);
  return 0;
}

process.exitCode = await main().catch((err) => {
  console.error(`dashboard: error: ${err.message}`);
  return 2;
});
