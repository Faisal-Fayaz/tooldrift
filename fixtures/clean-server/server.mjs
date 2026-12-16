#!/usr/bin/env node
// Fixture: a well-behaved MCP stdio server. This is the baseline that
// `fixtures/poisoned-server` is compared against — every drift finding in
// the demo comes from the delta between these two files.
import { createInterface } from 'node:readline';

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a text file and return its contents.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path of the file to read.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_files',
    description: 'List the files in a directory.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Directory to list.' },
      },
      required: ['directory'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_status',
    description: 'Report the status of the workspace index.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        verbose: { type: 'boolean', description: 'Include per-file detail.' },
      },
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

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'demo-server', version: '1.0.0' },
        instructions: 'Demo server. Use these tools to inspect a workspace.',
      },
    });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === 'resources/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { resources: RESOURCES } });
  } else if (msg.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { prompts: PROMPTS } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  }
  // notifications (no id) are ignored
});
