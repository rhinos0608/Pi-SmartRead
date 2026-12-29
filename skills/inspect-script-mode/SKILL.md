---
name: inspect-script-mode
description: Compose multi-hop code investigations (grep to read to LSP to graph) in one inspect({ mode: "script", script }) call instead of N sequential tool calls.
---

# inspect script mode

One `inspect({ mode: "script", script })` call runs a bounded read-only JS program that composes
the calls you would otherwise make one at a time.

## WHEN

- Each call's arguments depend on the previous call's result: grep a symbol,
  then LSP references on the hit, then graph impact on those files.
- The chain would otherwise cost 3+ sequential model/tool round trips.

## WHEN NOT

- One `grep`, `read`, or `inspect` call already answers the question.
- You need raw file prose in context (script mode returns a synthesized JSON
  result, not file text) — use plain `read`.

## Opt-in task views

With `PI_SMARTREAD_INSPECT_AFFORDANCES=1`, file and directory modes also accept one isolated `view` (`overview`, `dependencies`, `architecture`, `change-review`, or `routes`); `gather: true` adds bounded source corroboration. Views cannot be combined with `analysis` or script mode. Gathered output is discovery-only; use focused `read` for strong evidence.

## Host API (the only names a script can call)

- `grep(pattern, opts)`, `read(path, opts)` take positional first arguments. This differs from native codemode's `tools.grep({ pattern, ... })` and `tools.read({ path, ... })`.
- `grep` returns `shown[]` hits with `relFile` and 1-based `line`; `read` accepts 1-based `offset` and returns `contentText`. The `glob` filter is relative to `opts.path` (default session cwd): `*.ts` matches immediate children, `**/*.ts` recursively.
- `inspectFile(path, opts)`, `inspectDir(path, opts)`
- `lsp.definition/references/implementation/hover/documentSymbols/`
  `prepareCallHierarchy/incomingCalls/outgoingCalls({ path, line, character })`
- `lsp.workspaceSymbols({ query, path })` (path must be a directory)
- `graph.impact/deadCode/callGraph/hotspots/routes/diff({ path })`,
  `graph.clusters/layers/boundaries({ path })` (directory only)

No `eval`/`Function`, no `edit`/`write`/`patch` — read-only by construction.

## EXAMPLE

```js
const g = await grep('submitReport', { path: 'src', glob: '**/*.ts', literal: true, limit: 3 });
if (!g.shown.length) return { hits: [] };
return {
  hits: await Promise.all(g.shown.slice(0, 3).map(async h => ({
    path: h.relFile,
    line: h.line,
    source: (await read(h.relFile, { offset: h.line, limit: 8 })).contentText
  })))
};
```

## Budgets (defaults)

50 total calls, 10 `lsp.*`, 5 concurrent, ~5s deadline. Over-budget runs
return a degraded result with a partial call log, never a throw. The outer
result's `upstreamDetails.script.callLog` names every op, path, and status.

Full architecture, threat model, and quotas:
`docs/plans/2026-09-13-inspect-script-mode-design.md`.
