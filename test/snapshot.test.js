import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeSnapshot, stableStringify } from '../src/snapshot.js';

const toolA = {
  name: 'read_file',
  description: 'Read a file.',
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};
const toolB = {
  name: 'list_files',
  description: 'List files.',
  inputSchema: { type: 'object', properties: { directory: { type: 'string' } } },
};

test('hashes are stable regardless of tool order and key order', () => {
  const a = normalizeSnapshot({ tools: [toolA, toolB] });
  const b = normalizeSnapshot({ tools: [toolB, toolA] });
  assert.equal(a.surfaceHash, b.surfaceHash);
  assert.equal(a.contentHash, b.contentHash);

  const reordered = {
    inputSchema: { required: ['path'], properties: { path: { type: 'string' } }, type: 'object' },
    annotations: { readOnlyHint: true },
    description: 'Read a file.',
    name: 'read_file',
  };
  const c = normalizeSnapshot({ tools: [reordered, toolB] });
  assert.equal(a.surfaceHash, c.surfaceHash);
  assert.equal(a.contentHash, c.contentHash);
});

test('surface hash ignores description-only changes; content hash does not', () => {
  const a = normalizeSnapshot({ tools: [toolA] });
  const b = normalizeSnapshot({ tools: [{ ...toolA, description: 'Totally different prose.' }] });
  assert.equal(a.surfaceHash, b.surfaceHash, 'description edit must not change surfaceHash');
  assert.notEqual(a.contentHash, b.contentHash, 'description edit must change contentHash');
});

test('accepts a tools array, a tools/list response, and a previous snapshot', () => {
  const fromArray = normalizeSnapshot([toolA]);
  const fromResponse = normalizeSnapshot({ jsonrpc: '2.0', id: 1, result: { tools: [toolA] } });
  const fromToolsField = normalizeSnapshot({ tools: [toolA] });
  const fromSnapshot = normalizeSnapshot(fromArray);
  for (const snap of [fromResponse, fromToolsField, fromSnapshot]) {
    assert.equal(snap.contentHash, fromArray.contentHash);
    assert.equal(snap.tools.length, 1);
    assert.equal(snap.tools[0].name, 'read_file');
  }
});

test('rejects tools without a name', () => {
  assert.throws(() => normalizeSnapshot({ tools: [{ description: 'nameless' }] }), /missing a non-empty string "name"/);
  assert.throws(() => normalizeSnapshot({ nope: true }), /snapshot must be/);
});

test('stableStringify sorts keys recursively', () => {
  assert.equal(stableStringify({ b: { d: 1, c: 2 }, a: [3, { z: 1, y: 2 }] }), '{"a":[3,{"y":2,"z":1}],"b":{"c":2,"d":1}}');
});
