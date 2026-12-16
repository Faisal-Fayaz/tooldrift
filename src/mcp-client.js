// Minimal MCP stdio client: spawn a server, `initialize`, then walk
// `tools/list` (with cursor pagination) and normalise the result into a
// snapshot. Hand-rolled JSON-RPC over newline-delimited stdio — zero
// dependencies, no SDK version to pin.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { normalizeSnapshot } from './snapshot.js';

const DEFAULT_TIMEOUT_MS = 20_000;
const PROTOCOL_VERSION = '2025-03-26';

class McpStdioClient {
  constructor(command, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env = {}, cwd } = {}) {
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrTail = '';
    this.closed = false;

    this.child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      cwd,
    });

    this.child.on('error', (err) => {
      this.rejectAll(new Error(`failed to start server "${command}": ${err.message}`));
    });
    this.child.stderr?.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
    });
    this.child.on('exit', (code, signal) => {
      if (this.pending.size > 0) {
        const why = signal ? `terminated by signal ${signal}` : `exited with code ${code}`;
        this.rejectAll(
          new Error(`MCP server ${why} before responding.${this.stderrTail ? ` stderr: ${this.stderrTail.trim()}` : ''}`),
        );
      }
    });

    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on('line', (line) => this.onLine(line));
  }

  rejectAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return; // tolerate non-JSON noise on stdout
    }
    if (msg.id === undefined || msg.id === null || !this.pending.has(msg.id)) return;
    const { resolve, reject, timer } = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    clearTimeout(timer);
    if (msg.error) {
      reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
    } else {
      resolve(msg.result ?? {});
    }
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `timed out after ${this.timeoutMs}ms waiting for ${method}.${this.stderrTail ? ` stderr: ${this.stderrTail.trim()}` : ''}`,
          ),
        );
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.rl.close();
    } catch {}
    try {
      this.child.stdin.end();
    } catch {}
    if (this.child.exitCode !== null || this.child.signalCode) return;
    this.child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => this.child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (this.child.exitCode === null && !this.child.signalCode) {
      try {
        this.child.kill('SIGKILL');
      } catch {}
    }
  }
}

/**
 * Drive any MCP transport (stdio, streamable HTTP, SSE) through
 * initialize → notifications/initialized → tools/list + prompts/list
 * (both cursor-paginated) and normalise into a snapshot.
 * `request(method, params)` and `notify(method, params)` are transport hooks.
 * Prompt listing is best-effort: servers without prompts/list support simply
 * contribute none (recorded as an empty list, never an error).
 */
export async function collectSnapshot(request, notify, meta = {}) {
  const init = await request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'tooldrift', version: '0.2.0' },
  });
  notify('notifications/initialized');

  async function listAll(method, resultKey) {
    const items = [];
    let cursor;
    for (let page = 0; page < 100; page++) {
      const params = cursor ? { cursor } : {};
      const result = await request(method, params);
      if (Array.isArray(result[resultKey])) items.push(...result[resultKey]);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return items;
  }

  const tools = await listAll('tools/list', 'tools');
  let prompts = [];
  try {
    prompts = await listAll('prompts/list', 'prompts');
  } catch {
    prompts = []; // method not supported by this server
  }
  let resources = [];
  try {
    resources = await listAll('resources/list', 'resources');
  } catch {
    resources = []; // method not supported by this server
  }

  return normalizeSnapshot(
    { server: init.serverInfo ?? {}, instructions: init.instructions ?? null, tools, prompts, resources },
    { capturedAt: new Date().toISOString(), ...meta },
  );
}

/**
 * Capture a snapshot from a local stdio MCP server.
 * command: binary / script; args: its arguments.
 */
export async function captureSnapshot(command, args = [], options = {}) {
  const client = new McpStdioClient(command, args, options);
  try {
    return await collectSnapshot((m, p) => client.request(m, p), (m, p) => client.notify(m, p), {
      command: [command, ...args].join(' '),
    });
  } finally {
    await client.close();
  }
}
