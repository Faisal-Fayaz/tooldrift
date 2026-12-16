// Snapshot normalisation and hashing.
//
// A snapshot is everything an MCP server advertises in `tools/list` (plus
// serverInfo / instructions from `initialize`), normalised so that two
// captures of the same surface produce byte-identical JSON and hashes:
// object keys sorted, tools sorted by name, `undefined` dropped.
//
// Two hashes, answering different questions (same split as canary's lockfile):
//   surfaceHash — names, schemas, annotations. Changes when a tool is
//                 gained, lost, or reshaped.
//   contentHash — the above plus descriptions and server instructions.
//                 Changes when the server rewrites its prose.
// ToolDrift's job is to explain *what* changed between two snapshots; the
// hashes are just a quick "did anything change at all?" check.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const SNAPSHOT_SCHEMA_VERSION = 1;

export function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortDeep(value[key]);
    }
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(sortDeep(value));
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

/** The parts of a tool that make up its surface (everything but prose). */
export function surfaceProjection(tool) {
  const out = {};
  for (const key of ['name', 'title', 'inputSchema', 'outputSchema', 'annotations']) {
    if (tool[key] !== undefined) out[key] = tool[key];
  }
  return out;
}

/** The parts of a prompt that make up its surface (everything but prose). */
export function promptSurfaceProjection(prompt) {
  const out = {};
  for (const key of ['name', 'arguments']) {
    if (prompt[key] !== undefined) out[key] = prompt[key];
  }
  return out;
}

function extractPrompts(input, meta = {}) {
  const raw =
    meta.prompts ?? input?.prompts ?? input?.result?.prompts ?? input?.surface?.prompts ?? [];
  if (!Array.isArray(raw)) return [];
  const prompts = raw.map((prompt, i) => {
    if (!prompt || typeof prompt !== 'object' || typeof prompt.name !== 'string' || prompt.name === '') {
      throw new TypeError(`prompt at index ${i} is missing a non-empty string "name"`);
    }
    return sortDeep(prompt);
  });
  prompts.sort((a, b) => a.name.localeCompare(b.name));
  return prompts;
}

/** The parts of a resource that make up its surface (everything but prose). */
export function resourceSurfaceProjection(resource) {
  const out = {};
  for (const key of ['uri', 'name', 'mimeType']) {
    if (resource[key] !== undefined) out[key] = resource[key];
  }
  return out;
}

export function resourceKey(resource) {
  return resource?.uri ?? resource?.name ?? '';
}

function extractResources(input, meta = {}) {
  const raw =
    meta.resources ?? input?.resources ?? input?.result?.resources ?? input?.surface?.resources ?? [];
  if (!Array.isArray(raw)) return [];
  const resources = raw.map((resource, i) => {
    if (!resource || typeof resource !== 'object' || (!resource.uri && !resource.name)) {
      throw new TypeError(`resource at index ${i} needs at least a "uri" or a "name"`);
    }
    return sortDeep(resource);
  });
  resources.sort((a, b) => resourceKey(a).localeCompare(resourceKey(b)));
  return resources;
}

function extractTools(input) {
  if (Array.isArray(input)) return input;
  if (Array.isArray(input?.tools)) return input.tools;
  if (Array.isArray(input?.result?.tools)) return input.result.tools;
  if (Array.isArray(input?.surface?.tools)) return input.surface.tools;
  throw new TypeError(
    'snapshot must be a tools array, a tools/list response ({tools:[...]}), ' +
      'or a tooldrift snapshot object with a tools array',
  );
}

/**
 * Normalise any of: a tools array, a raw `tools/list` response, a previous
 * tooldrift snapshot, or `{server, instructions, tools}` (the live-capture
 * shape) into a canonical snapshot object with hashes.
 */
export function normalizeSnapshot(input, meta = {}) {
  const toolsRaw = extractTools(input);
  const serverRaw = input?.serverInfo ?? input?.server ?? input?.surface?.server ?? meta.server ?? {};
  const instructions = meta.instructions ?? input?.instructions ?? serverRaw?.instructions ?? null;

  const tools = toolsRaw.map((tool, i) => {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name === '') {
      throw new TypeError(`tool at index ${i} is missing a non-empty string "name"`);
    }
    return sortDeep(tool);
  });
  tools.sort((a, b) => a.name.localeCompare(b.name));

  const server = {
    name: serverRaw?.name ?? null,
    version: serverRaw?.version ?? null,
  };

  const prompts = extractPrompts(input, meta);
  const resources = extractResources(input, meta);
  const approval = meta.approval ?? input?.approval ?? null;

  const surfaceHash = sha256(
    stableStringify({
      tools: tools.map(surfaceProjection),
      prompts: prompts.map(promptSurfaceProjection),
      resources: resources.map(resourceSurfaceProjection),
    }),
  );
  const contentHash = sha256(stableStringify({ server, instructions, tools, prompts, resources }));

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    tool: 'tooldrift',
    capturedAt: meta.capturedAt ?? input?.capturedAt ?? null,
    command: meta.command ?? input?.command ?? null,
    server,
    instructions,
    tools,
    prompts,
    resources,
    approval: approval ? sortDeep(approval) : null,
    surfaceHash,
    contentHash,
  };
}

export async function loadSnapshotFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read snapshot ${path}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse snapshot ${path} as JSON: ${err.message}`);
  }
  return normalizeSnapshot(parsed);
}

export async function saveSnapshot(snapshot, path) {
  await mkdir(dirname(path) || '.', { recursive: true });
  await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
}
