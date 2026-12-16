// Agent MCP-config parsing.
//
// The servers an agent can reach are declared in its config file, in one of
// a handful of near-identical shapes:
//
//   Claude Desktop / Claude Code / Cursor : { "mcpServers": { name: {...} } }
//   VS Code (.vscode/mcp.json)            : { "servers":    { name: {...} } }
//   OpenCode                              : { "mcp":        { name: { type: "local"|"remote", ... } } }
//
// All normalise to [{ name, kind: 'stdio'|'remote', command?, args?, env?,
// url?, headers? }]. Values may contain `${env:VAR}` and `${workspaceFolder}`
// templates (VS Code style) — substituted from the process env and the
// config file's directory.

import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Strip // and /* *\/ comments outside strings (JSONC tolerance). */
export function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

export function parseJsonConfigText(text, source = '<config>') {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(stripJsonComments(text));
    } catch (err) {
      throw new Error(`cannot parse ${source} as JSON: ${err.message}`);
    }
  }
}

function substitute(value, { configDir, env }) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] ?? '')
    .replace(/\$\{workspaceFolder\}/g, configDir);
}

function substituteDeep(value, ctx) {
  if (typeof value === 'string') return substitute(value, ctx);
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, ctx));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteDeep(v, ctx);
    return out;
  }
  return value;
}

function stringifyEnv(envObj) {
  const out = {};
  for (const [k, v] of Object.entries(envObj ?? {})) out[k] = String(v);
  return out;
}

function normalizeEntry(name, rawEntry, format, ctx) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    throw new Error(`server "${name}" must be an object`);
  }
  const entry = substituteDeep(rawEntry, ctx);

  if (format === 'opencode') {
    if (entry.type === 'remote' || entry.url) {
      if (!entry.url) throw new Error(`server "${name}": remote entry needs a "url"`);
      return { name, kind: 'remote', url: String(entry.url), headers: entry.headers ?? {} };
    }
    // local: command is an argv array in OpenCode configs
    const argv = Array.isArray(entry.command) ? entry.command.map(String) : entry.command ? [String(entry.command), ...(entry.args ?? []).map(String)] : [];
    if (argv.length === 0) throw new Error(`server "${name}": local entry needs a "command"`);
    return {
      name,
      kind: 'stdio',
      command: argv[0],
      args: argv.slice(1),
      env: stringifyEnv(entry.environment ?? entry.env ?? {}),
    };
  }

  // mcpServers / servers shapes
  if (entry.url) {
    return { name, kind: 'remote', url: String(entry.url), headers: entry.headers ?? {} };
  }
  if (!entry.command) throw new Error(`server "${name}": entry needs a "command" or a "url"`);
  return {
    name,
    kind: 'stdio',
    command: String(entry.command),
    args: (entry.args ?? []).map(String),
    env: stringifyEnv(entry.env ?? {}),
  };
}

/**
 * Parse a parsed-JSON agent config into normalised server entries.
 * opts: { configDir, env } for template substitution.
 */
export function parseAgentConfig(raw, { source = '<config>', configDir = '.', env = process.env } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`agent config ${source} must be a JSON object`);
  }
  const ctx = { configDir, env };
  let format;
  let table;
  if (raw.mcpServers && typeof raw.mcpServers === 'object') {
    format = 'mcpServers';
    table = raw.mcpServers;
  } else if (raw.servers && typeof raw.servers === 'object') {
    format = 'servers';
    table = raw.servers;
  } else if (raw.mcp && typeof raw.mcp === 'object') {
    format = 'opencode';
    table = raw.mcp;
  } else {
    throw new Error(
      `agent config ${source} has no "mcpServers", "servers", or "mcp" table — is this an MCP client config?`,
    );
  }

  const servers = Object.entries(table)
    .filter(([, v]) => !(v && typeof v === 'object' && v.enabled === false))
    .map(([name, v]) => normalizeEntry(name, v, format, ctx))
    .sort((a, b) => a.name.localeCompare(b.name));

  return { format, servers };
}

export async function loadAgentConfigFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read agent config ${path}: ${err.message}`);
  }
  const raw = parseJsonConfigText(text, path);
  return parseAgentConfig(raw, { source: path, configDir: dirname(path) });
}
