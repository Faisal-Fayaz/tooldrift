import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSnapshotFile } from '../src/snapshot.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('corpus manifest is well-formed and every committed snapshot loads', async () => {
  const manifest = JSON.parse(readFileSync(join(root, 'corpus', 'servers.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.servers) && manifest.servers.length >= 3);

  for (const entry of manifest.servers) {
    assert.equal(typeof entry.name, 'string');
    assert.ok(Array.isArray(entry.command) && entry.command.length >= 1, `${entry.name} needs a command`);
    assert.equal(typeof entry.command[0], 'string');

    const snapshot = await loadSnapshotFile(join(root, 'corpus', 'snapshots', `${entry.name}.json`));
    assert.ok(snapshot.tools.length > 0, `${entry.name} snapshot should contain tools`);
    assert.ok(snapshot.surfaceHash && snapshot.contentHash);
    assert.equal(snapshot.server.name !== null, true, `${entry.name} should record a server name`);
  }
});

test('corpus includes the official everything server with prompts', async () => {
  const snapshot = await loadSnapshotFile(join(root, 'corpus', 'snapshots', 'everything.json'));
  assert.ok(snapshot.tools.length >= 10);
  assert.ok(snapshot.prompts.length >= 1);
});
