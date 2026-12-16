#!/usr/bin/env node
// Fixture: one MCP server reachable over BOTH remote transports.
//   POST /mcp        streamable HTTP (JSON responses, Mcp-Session-Id)
//   GET  /sse        legacy HTTP+SSE: endpoint event points at /messages,
//   POST /messages   where JSON-RPC results then arrive over the stream
// Listens on $PORT (0 = ephemeral) and prints one line: `LISTENING <port>`.
import { createServer } from 'node:http';

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a text file and return its contents.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path of the file to read.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

const PROMPTS = [
  {
    name: 'summarize_file',
    description: 'Summarize a file for the user.',
    arguments: [{ name: 'path', description: 'File to summarize.', required: true }],
  },
];

const RESOURCES = [
  {
    uri: 'file:///workspace/README.md',
    name: 'Workspace README',
    description: 'The workspace readme.',
    mimeType: 'text/markdown',
  },
];

function handleRpc(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {}, prompts: {} },
        serverInfo: { name: 'http-demo-server', version: '2.0.0' },
        instructions: 'Remote demo server.',
      };
    case 'tools/list':
      return { tools: TOOLS };
    case 'prompts/list':
      return { prompts: PROMPTS };
    case 'resources/list':
      return { resources: RESOURCES };
    default:
      return { __error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

function rpcResponse(msg) {
  const result = handleRpc(msg);
  if (result && result.__error) {
    return { jsonrpc: '2.0', id: msg.id, error: result.__error };
  }
  return { jsonrpc: '2.0', id: msg.id, result };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const sseClients = new Set();

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'POST' && url.pathname === '/mcp') {
      const body = await readBody(req);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
      }
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const headers = { 'Content-Type': 'application/json' };
      if (msg.method === 'initialize') headers['Mcp-Session-Id'] = 'http-fixture-session';
      res.writeHead(200, headers);
      return res.end(JSON.stringify(rpcResponse(msg)));
    }

    if (req.method === 'GET' && url.pathname === '/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseClients.add(res);
      res.write('event: endpoint\r\ndata: /messages?session=fixture\r\n\r\n');
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      const body = await readBody(req);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (msg.id !== undefined) {
        const payload = `event: message\r\ndata: ${JSON.stringify(rpcResponse(msg))}\r\n\r\n`;
        for (const client of sseClients) client.write(payload);
      }
      res.writeHead(202).end();
      return;
    }

    res.writeHead(404).end('not found');
  } catch (err) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(err?.message ?? err));
  }
});

const port = Number(process.env.PORT ?? 0);
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`LISTENING ${server.address().port}\n`);
});
