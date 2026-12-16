# Security policy

## Reporting a vulnerability

Please report security issues privately rather than opening a public issue:

- Use GitHub's **Report a vulnerability** button on this repository
  (Security → Advisories), or
- email the maintainer at fai504438@gmail.com.

Include: affected version, reproduction (a fixture MCP server that triggers
the issue is ideal), and impact. Expect an acknowledgement within a few days.

## Scope notes

tooldrift is a *detector*, not a sandbox:

- It connects to MCP servers you point it at and reads their advertised
  surface (`tools/list`, `prompts/list`, `resources/list`). It never calls
  tools. **Running a server is still running untrusted code** — review
  servers in an environment you're comfortable with first; canary's
  sandboxed probe phase is the companion for behaviour.
- Findings are pattern-based triage signals. A clean report means "nothing
  classified changed", never "this server is safe".
- Baseline signatures prove a snapshot is the one a key holder approved;
  they say nothing about whether the approval itself was wise.

## Supported versions

Latest minor release receives fixes. Older minors are best-effort.
