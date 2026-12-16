# Publishing to npm (trusted publishing)

Releases publish from GitHub Actions via **OIDC trusted publishing** — no
long-lived npm token in CI, no expiry to babysit, and npm provenance
attestations on every tarball.

`.github/workflows/publish.yml` is already wired (release published →
test → `npm publish --provenance --access public`). One manual step remains,
on npmjs.com's side, once per package:

1. Create/publish the package once (any method) so it exists on the registry.
2. On npmjs.com: package **tooldrift** → **Settings** → **Trusted Publisher**
   → **GitHub Actions**.
3. Enter owner `Faisal-Fayaz`, repository `tooldrift`, workflow filename
   `publish.yml`. (Environment name: leave blank.)
4. Save. From then on, publishing a GitHub release publishes to npm.

Until step 2 is done, the workflow's publish step will fail with an OIDC
error — that's the signal the setting is missing, not a code problem.

## Local fallback

```bash
npm login   # refresh ~/.npmrc
npm publish --access public
```

## Versioning

1. Bump `version` in `package.json`.
2. `gh release create vX.Y.Z` (tag must match) — the workflow does the rest.
