# Contributing to tooldrift

## Dev setup

Zero dependencies, no build step. Node ≥ 20.

```bash
git clone https://github.com/Faisal-Fayaz/tooldrift
cd tooldrift
npm test            # full suite (unit + live stdio/HTTP/SSE e2e)
node bin/tooldrift.js --help
```

## Ground rules

- **Deterministic core.** Findings must be reproducible from the two
  snapshots alone — no timestamps, randomness, or network in diff logic.
  Classification runs on *added* text only (delta semantics); keep it that way.
- **Fixtures are the proof.** New detection behaviour needs a fixture that
  triggers it (see `fixtures/poisoned-server`) and a test proving the clean
  fixture stays clean.
- **Zero runtime dependencies.** Prefer adding code to adding packages.
- **Every finding carries evidence** — before/after snippets and the matched
  text. A finding without evidence is a bug.
- Match the existing style: ESM, `node:test`, no build step.

## Corpus

`corpus/` baselines come from real servers. Refresh deliberately (and
review the diff before committing!):

```bash
npm run corpus:capture   # re-capture all corpus servers
npm run corpus:check     # diff live upstreams against committed baselines
```

## Releasing

Releases publish via npm Trusted Publishing from the `publish` workflow:

1. Bump `version` in `package.json`, update `CHANGELOG.md`.
2. `npm test` green.
3. Tag `vX.Y.Z` and create the GitHub release — the workflow publishes to
   npm with provenance. (See `docs/publishing.md` for the one-time setup.)
