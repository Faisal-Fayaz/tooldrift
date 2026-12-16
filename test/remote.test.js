import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureSnapshotRemote, inferTransport } from '../src/remote-client.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'tooldrift.js');
const fixture = join(root, 'fixtures', 'http-server', 'server.mjs');

test('transport inference: /mcp is http, everything else is sse, query wins', () => {
  assert.equal(inferTransport('https://host/mcp'), 'http');
  assert.equal(inferTransport('https://host/api/v1/mcp'), 'http');
  assert.equal(inferTransport('https://host/sse'), 'sse');
  assert.equal(inferTransport('https://host/whatever'), 'sse');
  assert.equal(inferTransport('https://host/whatever?transport=http'), 'http');
  assert.equal(inferTransport('https://host/mcp?transport=sse'), 'sse');
});

async function withFixtureServer(fn) {
  const child = spawn(process.execPath, [fixture], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('fixture server did not start')), 10_000);
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        const match = buf.match(/LISTENING (\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`fixture server exited early (${code})`));
      });
    });
    return await fn(port);
  } finally {
    child.kill('SIGKILL');
  }
}

test('streamable HTTP capture: initialize, session id, tools + prompts', async () => {
  await withFixtureServer(async (port) => {
    const snapshot = await captureSnapshotRemote(`http://127.0.0.1:${port}/mcp`, { timeoutMs: 10_000 });
    assert.equal(snapshot.server.name, 'http-demo-server');
    assert.deepEqual(snapshot.tools.map((t) => t.name), ['read_file']);
    assert.deepEqual(snapshot.prompts.map((p) => p.name), ['summarize_file']);
  });
});

test('legacy SSE capture: endpoint event, POSTed requests, streamed results', async () => {
  await withFixtureServer(async (port) => {
    const snapshot = await captureSnapshotRemote(`http://127.0.0.1:${port}/sse`, { timeoutMs: 10_000 });
    assert.equal(snapshot.server.name, 'http-demo-server');
    assert.deepEqual(snapshot.tools.map((t) => t.name), ['read_file']);
    assert.deepEqual(snapshot.prompts.map((p) => p.name), ['summarize_file']);
  });
});

test('CLI snapshot --url works for both transports and rejects unreachable URLs with exit 2', async () => {
  await withFixtureServer(async (port) => {
    for (const path of ['/mcp', '/sse']) {
      const res = spawnSync(process.execPath, [bin, 'snapshot', '--url', `http://127.0.0.1:${port}${path}`], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(res.status, 0, `${path}: ${res.stderr}`);
      const snapshot = JSON.parse(res.stdout);
      assert.equal(snapshot.server.name, 'http-demo-server');
      assert.equal(snapshot.tools[0].name, 'read_file');
    }
  });

  const bad = spawnSync(process.execPath, [bin, 'snapshot', '--url', 'http://127.0.0.1:1/mcp', '--timeout', '3000'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /error/);
});
