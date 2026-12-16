import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');
const cleanServer = join(root, 'fixtures', 'clean-server', 'server.mjs');
const poisonedServer = join(root, 'fixtures', 'poisoned-server', 'server.mjs');

function waitForOutput(getText, needle, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (getText().includes(needle)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for "${needle}"; saw:\n${getText()}`));
      }
    }, 100);
  });
}

test('watch --once behaves like check-config (exit codes)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-watch-once-'));
  const baselines = join(dir, '.tooldrift');
  const configPath = join(dir, 'agent.json');
  writeFileSync(configPath, JSON.stringify({ mcpServers: { svc: { command: process.execPath, args: [cleanServer] } } }));

  const runWatch = (extra = []) =>
    spawnSync(process.execPath, [bin, 'watch', '--once', '--from-config', configPath, '--baselines', baselines, ...extra], {
      encoding: 'utf8',
      timeout: 60_000,
    });

  const first = runWatch(); // bootstraps baseline as NEW
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /tick 1/);

  const clean = runWatch();
  assert.equal(clean.status, 0, clean.stderr);

  // Swap the server to the poisoned fixture: --once must exit 1.
  writeFileSync(configPath, JSON.stringify({ mcpServers: { svc: { command: process.execPath, args: [poisonedServer] } } }));
  const drifted = runWatch();
  assert.equal(drifted.status, 1, drifted.stderr);
});

test('watch alerts on worsening transitions (stderr + webhook), stops cleanly on SIGINT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tooldrift-watch-'));
  const baselines = join(dir, '.tooldrift');
  const configPath = join(dir, 'agent.json');
  const writeConfig = (server) =>
    writeFileSync(configPath, JSON.stringify({ mcpServers: { svc: { command: process.execPath, args: [server] } } }));
  writeConfig(cleanServer);

  const webhookHits = [];
  const webhookServer = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      webhookHits.push(JSON.parse(body));
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => webhookServer.listen(0, '127.0.0.1', r));
  const webhookPort = webhookServer.address().port;

  const child = spawn(
    process.execPath,
    [
      bin, 'watch',
      '--from-config', configPath,
      '--baselines', baselines,
      '--interval', '1',
      '--no-notify',
      '--webhook', `http://127.0.0.1:${webhookPort}/drift`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderrText = '';
  child.stderr.on('data', (c) => (stderrText += c));
  let stdoutText = '';
  child.stdout.on('data', (c) => (stdoutText += c));

  try {
    await waitForOutput(() => stderrText, 'tick 1');
    // Server swaps to the poisoned update between polls.
    writeConfig(poisonedServer);
    await waitForOutput(() => stderrText, 'ALERT');
    assert.match(stderrText, /svc new → unsafe-drift|svc clean → unsafe-drift|ALERT tooldrift: svc/);

    // Webhook should have received the transition event.
    const deadline = Date.now() + 10_000;
    while (webhookHits.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(webhookHits.length, 1);
    assert.equal(webhookHits[0].event, 'drift-transition');
    assert.equal(webhookHits[0].server, 'svc');
    assert.equal(webhookHits[0].to, 'unsafe-drift');
    assert.ok(Array.isArray(webhookHits[0].findings) && webhookHits[0].findings.length > 0);
  } finally {
    child.kill('SIGINT');
    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(-1);
      }, 10_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    webhookServer.close();
    assert.equal(exitCode, 0, `watch should exit 0 on SIGINT; stderr:\n${stderrText}\nstdout:\n${stdoutText}`);
    assert.match(stderrText, /stopped after/);
  }
});
