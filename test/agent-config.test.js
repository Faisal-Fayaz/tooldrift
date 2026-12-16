import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultConfigCandidates, parseAgentConfig, parseJsonConfigText, stripJsonComments } from '../src/agent-config.js';

test('mcpServers shape (Claude/Cursor): stdio + remote entries normalised and sorted', () => {
  const parsed = parseAgentConfig({
    mcpServers: {
      zeta: { command: 'npx', args: ['-y', 'zeta-server'], env: { TOKEN: 'x' } },
      alpha: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer k' } },
      disabled_one: { command: 'npx', args: ['off'], enabled: false },
    },
  });
  assert.equal(parsed.format, 'mcpServers');
  assert.deepEqual(parsed.servers.map((s) => s.name), ['alpha', 'zeta']);
  assert.equal(parsed.servers[0].kind, 'remote');
  assert.equal(parsed.servers[1].kind, 'stdio');
  assert.deepEqual(parsed.servers[1].args, ['-y', 'zeta-server']);
  assert.deepEqual(parsed.servers[1].env, { TOKEN: 'x' });
});

test('servers shape (VS Code mcp.json) is recognised', () => {
  const parsed = parseAgentConfig({ servers: { fs: { command: 'npx', args: ['srv'] } } });
  assert.equal(parsed.format, 'servers');
  assert.equal(parsed.servers[0].name, 'fs');
  assert.equal(parsed.servers[0].kind, 'stdio');
});

test('OpenCode shape: local argv command + remote url', () => {
  const parsed = parseAgentConfig({
    mcp: {
      local_one: { type: 'local', command: ['npx', '-y', 'some-server'], environment: { A: '1' } },
      remote_one: { type: 'remote', url: 'https://host/mcp' },
    },
  });
  assert.equal(parsed.format, 'opencode');
  const local = parsed.servers.find((s) => s.name === 'local_one');
  assert.equal(local.command, 'npx');
  assert.deepEqual(local.args, ['-y', 'some-server']);
  assert.deepEqual(local.env, { A: '1' });
  const remote = parsed.servers.find((s) => s.name === 'remote_one');
  assert.equal(remote.kind, 'remote');
  assert.equal(remote.url, 'https://host/mcp');
});

test('${env:VAR} and ${workspaceFolder} substitution (string values only)', () => {
  const parsed = parseAgentConfig(
    {
      mcpServers: {
        s: { command: '${workspaceFolder}/bin/run', args: ['--token=${env:MY_TOKEN}'], env: { K: '${env:OTHER}' } },
      },
    },
    { configDir: '/work/proj', env: { MY_TOKEN: 'secret', OTHER: 'v' } },
  );
  assert.equal(parsed.servers[0].command, '/work/proj/bin/run');
  assert.deepEqual(parsed.servers[0].args, ['--token=secret']);
  assert.deepEqual(parsed.servers[0].env, { K: 'v' });
});

test('JSONC: comments are stripped outside strings, preserved inside them', () => {
  const text = `{
    // a comment with "quotes"
    "mcpServers": {
      "s": { "command": "npx", "args": ["-y", "srv"] /* inline */ }
    }
  }`;
  const raw = parseJsonConfigText(text, 'mcp.json');
  assert.equal(raw.mcpServers.s.command, 'npx');
  assert.equal(stripJsonComments('"http://x//y"'), '"http://x//y"');
});

test('Claude Code nested projects.<path>.mcpServers are flattened with project prefix', () => {
  const parsed = parseAgentConfig({
    projects: {
      '/home/u/code/myapp': { mcpServers: { db: { command: 'npx', args: ['db-server'] } } },
      '/home/u/code/other': { mcpServers: {} },
    },
  });
  assert.equal(parsed.format, 'claude-projects');
  assert.deepEqual(parsed.servers.map((s) => s.name), ['myapp:db']);
  assert.equal(parsed.servers[0].command, 'npx');
});

test('discovery candidates include the well-known locations for the platform', () => {
  const linux = defaultConfigCandidates({ platform: 'linux', env: {}, home: '/home/u' });
  const paths = linux.map((c) => c.path);
  assert.ok(paths.includes('/home/u/.claude.json'));
  assert.ok(paths.some((p) => p.includes('opencode')));
  assert.ok(paths.some((p) => p.includes('Cursor')));
  const mac = defaultConfigCandidates({ platform: 'darwin', env: {}, home: '/Users/u' });
  assert.ok(mac.some((c) => c.path.includes('Library/Application Support/Claude')));
});

test('invalid configs throw clear errors', () => {
  assert.throws(() => parseAgentConfig({}), /no "mcpServers", "servers", or "mcp" table/);
  assert.throws(() => parseAgentConfig({ mcpServers: { bad: {} } }), /needs a "command" or a "url"/);
  assert.throws(() => parseAgentConfig({ mcp: { bad: { type: 'local' } } }), /needs a "command"/);
  assert.throws(() => parseJsonConfigText('{not json', 'x.json'), /cannot parse x\.json/);
});
