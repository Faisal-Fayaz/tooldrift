// Remote MCP capture: streamable HTTP and the older HTTP+SSE transport.
//
// Streamable HTTP (modern): JSON-RPC POSTs to one endpoint; the server may
// answer with plain JSON or an SSE stream, and may assign an
// `Mcp-Session-Id` at initialize that must be echoed afterwards.
//
// HTTP+SSE (legacy): a GET opens an event stream; the server announces a
// per-session POST endpoint in an `endpoint` event, and JSON-RPC results
// arrive back over the stream matched by id.

import { collectSnapshot } from './mcp-client.js';

const DEFAULT_TIMEOUT_MS = 20_000;
const PROTOCOL_VERSION = '2025-03-26';

export function inferTransport(url) {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.get('transport') === 'http') return 'http';
    if (parsed.searchParams.get('transport') === 'sse') return 'sse';
    return parsed.pathname.includes('/mcp') ? 'http' : 'sse';
  } catch {
    return 'http';
  }
}

function parseSseMessages(text) {
  // Returns parsed JSON payloads from `data:` lines.
  const payloads = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      payloads.push(JSON.parse(data));
    } catch {
      // not JSON payload (e.g. a bare endpoint URL handled elsewhere)
    }
  }
  return payloads;
}

class HttpMcpClient {
  constructor(url, { timeoutMs = DEFAULT_TIMEOUT_MS, headers = {} } = {}) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.headers = headers;
    this.sessionId = null;
    this.nextId = 1;
  }

  async #post(body) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const response = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const sid = response.headers.get('mcp-session-id');
    if (sid && !this.sessionId) this.sessionId = sid;
    return response;
  }

  async request(method, params = {}) {
    const id = this.nextId++;
    let response;
    try {
      response = await this.#post({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      throw new Error(`remote MCP request ${method} failed (${this.url}): ${err.message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`remote MCP request ${method} failed with HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    if (!text.trim()) return {};
    const messages = parseSseMessages(text);
    let candidates = messages;
    if (candidates.length === 0) {
      try {
        candidates = [JSON.parse(text)];
      } catch {
        throw new Error(`remote MCP request ${method}: unparseable response from ${this.url}`);
      }
    }
    const message = candidates.find((c) => c && typeof c === 'object' && c.id === id);
    if (!message) throw new Error(`remote MCP request ${method}: no response with id ${id} from ${this.url}`);
    if (message.error) throw new Error(`MCP error ${message.error.code}: ${message.error.message}`);
    return message.result ?? {};
  }

  async notify(method, params = {}) {
    try {
      await this.#post({ jsonrpc: '2.0', method, params });
    } catch {
      // notifications are fire-and-forget; servers may answer 202/empty
    }
  }
}

class SseMcpClient {
  constructor(url, { timeoutMs = DEFAULT_TIMEOUT_MS, headers = {} } = {}) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.headers = headers;
    this.nextId = 1;
    this.pending = new Map();
    this.postUrl = null;
    this.abort = new AbortController();
    this.endpointReady = new Promise((resolve, reject) => {
      this.resolveEndpoint = resolve;
      this.rejectEndpoint = reject;
    });
    // Avoid an unhandled rejection if the stream fails before anyone awaits.
    this.endpointReady.catch(() => {});
    this.loop = this.#readLoop().catch((err) => {
      this.rejectEndpoint(err);
      this.#rejectAll(err);
    });
  }

  #rejectAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  async #readLoop() {
    const response = await fetch(this.url, {
      headers: { Accept: 'text/event-stream', ...this.headers },
      signal: this.abort.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`SSE connect to ${this.url} failed with HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = 'message';
    let dataLines = [];

    const dispatch = () => {
      const dataText = dataLines.join('\n');
      const name = eventName;
      eventName = 'message';
      dataLines = [];
      if (!dataText) return;
      if (name === 'endpoint') {
        try {
          this.postUrl = new URL(dataText.trim(), this.url).href;
        } catch {
          this.postUrl = dataText.trim();
        }
        this.resolveEndpoint(this.postUrl);
        return;
      }
      let message;
      try {
        message = JSON.parse(dataText);
      } catch {
        return;
      }
      if (message && message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        if (message.error) reject(new Error(`MCP error ${message.error.code}: ${message.error.message}`));
        else resolve(message.result ?? {});
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trimEnd();
        buffer = buffer.slice(newline + 1);
        if (line === '') {
          dispatch();
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
    }
    dispatch();
  }

  async #waitForEndpoint() {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for SSE endpoint event from ${this.url}`)), this.timeoutMs);
    });
    try {
      return await Promise.race([this.endpointReady, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method, params = {}) {
    const postUrl = await this.#waitForEndpoint();
    const id = this.nextId++;
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out after ${this.timeoutMs}ms waiting for ${method} over SSE`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    let response;
    try {
      response = await fetch(postUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const entry = this.pending.get(id);
      this.pending.delete(id);
      if (entry) clearTimeout(entry.timer);
      throw new Error(`SSE POST for ${method} failed (${postUrl}): ${err.message}`);
    }
    if (!response.ok && response.status !== 202) {
      const entry = this.pending.get(id);
      this.pending.delete(id);
      if (entry) clearTimeout(entry.timer);
      throw new Error(`SSE POST for ${method} failed with HTTP ${response.status}`);
    }
    return responsePromise;
  }

  async notify(method, params = {}) {
    try {
      const postUrl = await this.#waitForEndpoint();
      await fetch(postUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers },
        body: JSON.stringify({ jsonrpc: '2.0', method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // fire-and-forget
    }
  }

  close() {
    this.abort.abort();
  }
}

/**
 * Capture a snapshot from a remote MCP server.
 * transport: 'http' | 'sse' | 'auto' (default: inferred from the URL —
 * `/mcp` paths are streamable HTTP, anything else is legacy SSE).
 */
export async function captureSnapshotRemote(url, options = {}) {
  const transport = options.transport && options.transport !== 'auto' ? options.transport : inferTransport(url);
  const client =
    transport === 'sse' ? new SseMcpClient(url, options) : new HttpMcpClient(url, options);
  try {
    return await collectSnapshot((m, p) => client.request(m, p), (m, p) => client.notify(m, p), {
      command: `remote:${transport} ${url}`,
    });
  } finally {
    client.close?.();
  }
}

export { PROTOCOL_VERSION as REMOTE_PROTOCOL_VERSION };
