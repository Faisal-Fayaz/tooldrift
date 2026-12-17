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

const VERDICT_META = {
  clean: { label: 'Clean', rank: 0 },
  baseline: { label: 'Baseline only', rank: 1 },
  drift: { label: 'Drift', rank: 2 },
  'unsafe-drift': { label: 'Unsafe drift', rank: 3 },
  ERROR: { label: 'Capture error', rank: 4 },
};

function relativeTime(iso, now) {
  if (!iso) return '—';
  const diffMs = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) return iso.slice(0, 10);
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return iso.slice(0, 10);
}

function ecosystemOf(row) {
  const pkg = row.package || '';
  if (pkg.includes('@modelcontextprotocol/') || pkg.startsWith('@')) return 'npm';
  return 'PyPI';
}

function initials(name) {
  const parts = name.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return '?';
}

function hueFor(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  return hash;
}

function donutStyle(counts, total) {
  if (total === 0) return 'background: var(--track)';
  const colors = { clean: '#3fb950', drift: '#d29922', 'unsafe-drift': '#f85149', ERROR: '#8b949e', baseline: '#58a6ff' };
  let acc = 0;
  const stops = [];
  for (const [verdict, color] of Object.entries(colors)) {
    const n = counts[verdict] ?? 0;
    if (!n) continue;
    const from = (acc / total) * 360;
    acc += n;
    const to = (acc / total) * 360;
    stops.push(`${color} ${from}deg ${to}deg`);
  }
  return `background: conic-gradient(${stops.join(', ')})`;
}

const CSS = `
  :root {
    --bg: #0a0e14; --bg-grad: radial-gradient(900px 420px at 15% -10%, rgba(88,166,255,.14), transparent 60%),
                               radial-gradient(700px 380px at 90% -20%, rgba(63,185,80,.10), transparent 60%);
    --panel: #12161d; --panel-2: #171d26; --border: #232b36; --border-strong: #303a47;
    --text: #e6edf3; --muted: #8b98a9; --faint: #5f6b7a;
    --accent: #58a6ff; --green: #3fb950; --amber: #d29922; --red: #f85149; --gray: #8b949e;
    --track: #21262d; --radius: 14px;
    --shadow: 0 8px 30px rgba(0,0,0,.35);
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f8fa; --bg-grad: radial-gradient(900px 420px at 15% -10%, rgba(88,166,255,.16), transparent 60%),
                                 radial-gradient(700px 380px at 90% -20%, rgba(63,185,80,.12), transparent 60%);
      --panel: #ffffff; --panel-2: #f0f3f7; --border: #d8dee4; --border-strong: #c3ccd4;
      --text: #1c2330; --muted: #5b6a7a; --faint: #8a97a5;
      --track: #e4e9ef; --shadow: 0 8px 24px rgba(31,45,61,.08);
    }
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0; background: var(--bg-grad), var(--bg); color: var(--text);
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 0 24px 64px; }
  .topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 18px 0 6px;
  }
  .brand { display: flex; align-items: center; gap: 12px; font-weight: 700; font-size: 17px; letter-spacing: -.01em; }
  .logo {
    width: 34px; height: 34px; border-radius: 9px; display: grid; place-items: center; flex: none;
    background: linear-gradient(135deg, #1f6feb, #3fb950); color: #fff; box-shadow: var(--shadow);
  }
  .logo svg { width: 19px; height: 19px; }
  .topnav { display: flex; gap: 8px; }
  .topnav a {
    color: var(--muted); text-decoration: none; font-size: 13.5px; font-weight: 600;
    padding: 7px 13px; border: 1px solid var(--border); border-radius: 999px; background: var(--panel);
    transition: color .15s, border-color .15s;
  }
  .topnav a:hover { color: var(--text); border-color: var(--border-strong); }
  .hero {
    display: grid; grid-template-columns: 1fr auto; gap: 32px; align-items: center;
    padding: 40px 0 8px;
  }
  .hero h1 { font-size: clamp(28px, 4.5vw, 44px); line-height: 1.12; margin: 0 0 14px; letter-spacing: -.02em; font-weight: 800; }
  .hero h1 .grad {
    background: linear-gradient(92deg, var(--accent), var(--green));
    -webkit-background-clip: text; background-clip: text; color: transparent;
  }
  .hero p { color: var(--muted); max-width: 620px; margin: 0 0 22px; font-size: 16px; }
  .stats { display: flex; flex-wrap: wrap; gap: 10px; }
  .stat {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    padding: 10px 16px; min-width: 96px;
  }
  .stat b { display: block; font-size: 22px; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .stat span { color: var(--muted); font-size: 11.5px; text-transform: uppercase; letter-spacing: .07em; font-weight: 700; }
  .donut-wrap { text-align: center; }
  .donut {
    width: 150px; height: 150px; border-radius: 50%; margin: 0 auto 10px; position: relative;
    box-shadow: var(--shadow);
  }
  .donut::after {
    content: ""; position: absolute; inset: 16px; border-radius: 50%; background: var(--panel);
  }
  .donut-center {
    position: absolute; inset: 0; display: grid; place-content: center; z-index: 1; text-align: center;
  }
  .donut-center b { font-size: 30px; line-height: 1; font-variant-numeric: tabular-nums; }
  .donut-center span { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .07em; font-weight: 700; }
  .legend { display: flex; flex-direction: column; gap: 3px; font-size: 12.5px; color: var(--muted); }
  .legend i { width: 9px; height: 9px; border-radius: 3px; display: inline-block; margin-right: 7px; }
  .section-title { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin: 40px 0 16px; }
  .section-title h2 { margin: 0; font-size: 19px; letter-spacing: -.01em; }
  .section-title .hint { color: var(--faint); font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; }
  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 20px; display: flex; flex-direction: column; gap: 14px;
    transition: transform .15s ease, border-color .15s ease, box-shadow .15s ease;
  }
  .card:hover { transform: translateY(-2px); border-color: var(--border-strong); box-shadow: var(--shadow); }
  .card-head { display: flex; align-items: flex-start; gap: 12px; }
  .avatar {
    width: 42px; height: 42px; border-radius: 12px; flex: none; display: grid; place-items: center;
    font-weight: 800; font-size: 14px; color: #fff;
    background: linear-gradient(135deg, hsl(var(--h) 65% 48%), hsl(calc(var(--h) + 40) 65% 38%));
  }
  .card-title { flex: 1; min-width: 0; }
  .card-title h3 { margin: 1px 0 2px; font-size: 16.5px; letter-spacing: -.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card-title .server-name { color: var(--muted); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge {
    display: inline-flex; align-items: center; gap: 7px; flex: none;
    font-size: 12px; font-weight: 700; padding: 5px 11px; border-radius: 999px; border: 1px solid transparent;
  }
  .badge::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .badge-clean { color: var(--green); background: color-mix(in srgb, var(--green) 13%, transparent); border-color: color-mix(in srgb, var(--green) 35%, transparent); }
  .badge-drift { color: var(--amber); background: color-mix(in srgb, var(--amber) 13%, transparent); border-color: color-mix(in srgb, var(--amber) 38%, transparent); }
  .badge-unsafe-drift { color: var(--red); background: color-mix(in srgb, var(--red) 13%, transparent); border-color: color-mix(in srgb, var(--red) 40%, transparent); }
  .badge-baseline, .badge-ERROR { color: var(--gray); background: color-mix(in srgb, var(--gray) 13%, transparent); border-color: color-mix(in srgb, var(--gray) 32%, transparent); }
  .pkg { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; color: var(--muted); word-break: break-all; }
  .tag { font-size: 11px; font-weight: 800; letter-spacing: .05em; text-transform: uppercase; border: 1px solid var(--border-strong); color: var(--muted); border-radius: 6px; padding: 2px 7px; white-space: nowrap; display: inline-block; vertical-align: 1px; margin-left: 6px; }
  .pkg .tag { margin-left: 6px; }
  .counts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
  .count { text-align: center; }
  .count b { display: block; font-size: 21px; line-height: 1.15; font-variant-numeric: tabular-nums; }
  .count span { color: var(--muted); font-size: 10.5px; text-transform: uppercase; letter-spacing: .07em; font-weight: 700; }
  .bar { height: 5px; border-radius: 3px; background: var(--track); overflow: hidden; margin-top: 7px; }
  .bar i { display: block; height: 100%; border-radius: 3px; background: linear-gradient(90deg, var(--accent), var(--green)); }
  .meta { font-size: 12.5px; color: var(--muted); display: grid; gap: 5px; }
  .meta .row { display: flex; justify-content: space-between; gap: 12px; }
  .meta code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--text); font-size: 12px; }
  .cta {
    margin-top: 44px; border: 1px solid var(--border); border-radius: var(--radius);
    background: var(--panel); padding: 26px; display: grid; gap: 14px;
  }
  .cta h2 { margin: 0; font-size: 21px; letter-spacing: -.01em; }
  .cta p { margin: 0; color: var(--muted); max-width: 640px; }
  .install {
    display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
    background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13.5px; overflow-x: auto;
  }
  .install .cmd { white-space: nowrap; }
  .install .cmd b { color: var(--green); font-weight: 700; }
  footer { margin-top: 36px; color: var(--faint); font-size: 13px; display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  footer a { color: var(--muted); text-decoration: none; font-weight: 600; }
  footer a:hover { color: var(--text); }
  @media (max-width: 760px) {
    .hero { grid-template-columns: 1fr; }
    .donut-wrap { justify-self: start; text-align: left; }
    .legend { flex-direction: row; flex-wrap: wrap; }
  }
  @media (prefers-reduced-motion: reduce) {
    * { transition: none !important; }
    html { scroll-behavior: auto; }
  }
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
  const now = new Date();

  const rows = [];
  for (const entry of manifest.servers) {
    let snapshot = null;
    try {
      snapshot = await loadSnapshotFile(join(root, 'corpus', 'snapshots', `${entry.name}.json`));
    } catch {
      snapshot = null;
    }
    rows.push({
      name: entry.name,
      package: entry.package ?? entry.command?.join(' ') ?? '',
      server: snapshot?.server ?? null,
      capturedAt: snapshot?.capturedAt ?? null,
      tools: snapshot?.tools?.length ?? 0,
      prompts: snapshot?.prompts?.length ?? 0,
      resources: snapshot?.resources?.length ?? 0,
      surfaceHash: snapshot?.surfaceHash ?? null,
      contentHash: snapshot?.contentHash ?? null,
      verdict: verdicts.get(entry.name) ?? 'baseline',
    });
  }

  const sorted = [...rows].sort((a, b) => {
    const rankDiff = (VERDICT_META[a.verdict]?.rank ?? 1) - (VERDICT_META[b.verdict]?.rank ?? 1);
    return rankDiff !== 0 ? rankDiff : a.name.localeCompare(b.name);
  });

  const counts = {};
  for (const r of rows) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
  const totalTools = rows.reduce((n, r) => n + r.tools, 0);
  const totalPrompts = rows.reduce((n, r) => n + r.prompts, 0);
  const totalResources = rows.reduce((n, r) => n + r.resources, 0);
  const maxTools = Math.max(1, ...rows.map((r) => r.tools));
  const cleanCount = counts.clean ?? 0;

  const legendRows = Object.entries(counts)
    .sort((a, b) => (VERDICT_META[a[0]]?.rank ?? 9) - (VERDICT_META[b[0]]?.rank ?? 9))
    .map(([verdict, n]) => {
      const color = { clean: '#3fb950', drift: '#d29922', 'unsafe-drift': '#f85149', ERROR: '#8b949e', baseline: '#58a6ff' }[verdict] ?? '#888';
      return `<span><i style="background:${color}"></i>${esc(VERDICT_META[verdict]?.label ?? verdict)} · ${n}</span>`;
    })
    .join('');

  const cards = sorted
    .map((row) => {
      const meta = VERDICT_META[row.verdict] ?? VERDICT_META.baseline;
      const barPct = Math.round((row.tools / maxTools) * 100);
      return `
      <article class="card">
        <div class="card-head">
          <div class="avatar" style="--h:${hueFor(row.name)}" aria-hidden="true">${esc(initials(row.name))}</div>
          <div class="card-title">
            <h3 title="${esc(row.name)}">${esc(row.name)}</h3>
            <div class="server-name" title="${esc(row.server?.name ?? '')}">${esc(row.server?.name ?? 'unknown server')}${row.server?.version ? ` v${esc(row.server.version)}` : ''}</div>
          </div>
          <span class="badge badge-${esc(row.verdict)}" role="status">${esc(meta.label)}</span>
        </div>
        <div class="pkg">${esc(row.package)} <span class="tag">${esc(ecosystemOf(row))}</span></div>
        <div class="counts">
          <div class="count"><b>${row.tools}</b><span>tools</span><div class="bar"><i style="width:${barPct}%"></i></div></div>
          <div class="count"><b>${row.prompts}</b><span>prompts</span></div>
          <div class="count"><b>${row.resources}</b><span>resources</span></div>
        </div>
        <div class="meta">
          <div class="row"><span>Captured</span><span>${esc(relativeTime(row.capturedAt, now))} · ${esc((row.capturedAt ?? '').slice(0, 10))}</span></div>
          <div class="row"><span>Surface</span><code title="${esc(row.surfaceHash ?? '')}">${esc(String(row.surfaceHash).slice(0, 16))}…</code></div>
          <div class="row"><span>Content</span><code title="${esc(row.contentHash ?? '')}">${esc(String(row.contentHash).slice(0, 16))}…</code></div>
        </div>
      </article>`;
    })
    .join('\n');

  const checkedNote = reportText ? 'latest live check shown per card' : 'baselines only — run the corpus check for live verdicts';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="tooldrift corpus: well-known MCP servers captured, baselined, and watched for silent drift.">
<title>tooldrift corpus — MCP drift watch</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <nav class="topbar">
    <div class="brand">
      <span class="logo" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20 10 4l3 9 2-4 5 11"/></svg></span>
      tooldrift <span style="color:var(--faint);font-weight:600">corpus</span>
    </div>
    <div class="topnav">
      <a href="https://github.com/Faisal-Fayaz/tooldrift">GitHub</a>
      <a href="https://www.npmjs.com/package/tooldrift">npm</a>
      <a href="data.json">data.json</a>
    </div>
  </nav>

  <header class="hero">
    <div>
      <h1>Your MCP servers changed.<br><span class="grad">We noticed.</span></h1>
      <p>Well-known MCP servers, captured and baselined by
      <a href="https://github.com/Faisal-Fayaz/tooldrift" style="color:var(--accent);text-decoration:none;font-weight:600">tooldrift</a>.
      Every week the live upstream surface is re-captured and diffed against the reviewed baseline —
      ${esc(checkedNote)}. Generated ${esc(now.toISOString().replace('T', ' ').slice(0, 16))} UTC.</p>
      <div class="stats">
        <div class="stat"><b>${rows.length}</b><span>servers</span></div>
        <div class="stat"><b>${totalTools}</b><span>tools</span></div>
        <div class="stat"><b>${totalPrompts}</b><span>prompts</span></div>
        <div class="stat"><b>${totalResources}</b><span>resources</span></div>
      </div>
    </div>
    <div class="donut-wrap">
      <div class="donut" style="${donutStyle(counts, rows.length)}" role="img" aria-label="${cleanCount} of ${rows.length} servers clean">
        <div class="donut-center"><div><b>${cleanCount}/${rows.length}</b><br><span>clean</span></div></div>
      </div>
      <div class="legend">${legendRows}</div>
    </div>
  </header>

  <main>
    <div class="section-title">
      <h2>Watched servers</h2>
      <span class="hint">sorted by verdict — problems first</span>
    </div>
    <div class="grid">${cards}
    </div>

    <section class="cta">
      <h2>Watch your own servers</h2>
      <p>Snapshot a server&apos;s tool surface the day you review it. When it changes — new instructions in a
      description, a quietly dropped <code>readOnlyHint</code>, a widened schema — tooldrift explains exactly
      what changed and why it matters, in CI or on your machine.</p>
      <div class="install">
        <span class="cmd"><b>$</b> npm install -g tooldrift &nbsp;·&nbsp; tooldrift snapshot --out baseline.json -- npx -y some-server</span>
      </div>
    </section>
  </main>

  <footer>
    <span>Baselines pinned to exact versions for reproducible captures; bump deliberately via corpus re-capture.</span>
    <span><a href="https://github.com/Faisal-Fayaz/tooldrift">github.com/Faisal-Fayaz/tooldrift</a> · MIT</span>
  </footer>
</div>
</body>
</html>
`;

  await mkdir(opts.out, { recursive: true });
  await writeFile(join(opts.out, 'index.html'), html, 'utf8');
  await writeFile(join(opts.out, 'data.json'), `${JSON.stringify({ generatedAt: now.toISOString(), servers: rows }, null, 2)}\n`, 'utf8');
  process.stdout.write(`dashboard: wrote ${join(opts.out, 'index.html')} (${rows.length} servers)\n`);
  return 0;
}

process.exitCode = await main().catch((err) => {
  console.error(`dashboard: error: ${err.message}`);
  return 2;
});
