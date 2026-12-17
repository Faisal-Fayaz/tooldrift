# Changelog

All notable changes to tooldrift are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [0.6.0] — 2026-12-17

### Added
- **Transparency log**: hash-chained append-only record of signings/approvals
  (`sign`, `accept --sign-key`, batch `--sign-key` append automatically);
  `verify-log` command and `verify --log` detect rewritten, deleted, or
  reordered history. Journal entries are chain-linked on append too.

## [0.5.0] — 2026-12-16

### Added
- **Config auto-discovery**: `check-config` / `snapshot-config` / `watch`
  find agent MCP configs on their own (Claude Code incl. per-project nested
  servers, Claude Desktop, Cursor, VS Code, OpenCode); `--discover` explicit.
- **`watch` mode**: poll configured servers on an interval, journal every
  poll, alert only on status *transitions* into drift (desktop notification,
  optional webhook POST). `--once` for single-poll CI use.
- **Baseline signing**: Ed25519 `keygen` / `sign` / `verify`; `--sign-key` on
  accept/batch commands; `--public-key` + `--require-signature` enforcement
  on diff/check/batch in CI.
- **`doctor`** command: Node version, discovered configs, baseline validity,
  journal readability, signing-key presence.
- **`completions`** command: bash/zsh/fish completion scripts.
- **Public drift dashboard**: weekly GitHub Pages site generated from the
  corpus (`scripts/dashboard.mjs`, `pages.yml` workflow).

## [0.4.0] — 2026-12-16

### Added
- Agent-config batch mode: `check-config` / `snapshot-config` for
  Claude/Cursor/VS Code (`mcpServers`/`servers`) and OpenCode (`mcp`) configs.
- Drift journal: append-only JSONL audit trail with `history` command.

## [0.3.0] — 2026-12-16

### Added
- `resources/list` capture and diffing (credential-shaped additions escalate).
- GitHub Action gains `issue-on-drift` automation; scheduled example workflow.
- Python corpus servers (time/fetch/git via uvx).
- Demo GIF in README; dogfooding workflows in toolwall and canary.

## [0.2.0] — 2026-12-16

### Added
- GitHub Action (`action.yml`) with PR comments and artifact uploads.
- SARIF output (`--format sarif`); `render` command to re-render JSON diffs.
- Suppressions via `.tooldriftrc.json` and `accept` re-baselining with
  approval metadata.
- `prompts/list` capture and diffing.
- Remote capture over streamable HTTP and legacy SSE (`--url`).
- Real-world corpus (official npm MCP servers) + weekly drift watch.
- `policy` (toolwall policy generation) and `import-canary` commands.
- npm Trusted Publishing workflow with provenance.

## [0.1.0] — 2026-12-16

### Added
- Initial release: `snapshot` / `diff` / `check` over MCP stdio servers;
  semantic diff of tools (descriptions, annotations, schemas), rename
  detection, surface/content hashes, text/JSON/Markdown reports.
