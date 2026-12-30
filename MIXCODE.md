# MixCode fork rules

Fork-local rules for this checkout. Upstream's contributor rules stay in `AGENTS.md`; these do
not come from upstream.

## Branch

Use `master` for local commits.

## Upstream sync

Merge upstream release tags into `master`; never rebase the fork onto upstream. A merge keeps
fork commit SHAs stable and keeps `--first-parent` usable for separating fork commits from
upstream ones, and each conflict is resolved once. A rebase rewrites every fork commit SHA on
each sync and re-opens the same conflicts.

Match the upstream release tag for all content unrelated to MixCode, including differences left
by earlier merges. In `git diff <tag> HEAD`, every remaining change must serve a specific MixCode
feature or record the sync. Keep edits in shared files to the integration that MixCode requires.

In shared files, use `// MIXCODE:` only where the code leaves a fork constraint unclear.
Explain why it matters or what would break without it. Prefer prefixing an existing fork
comment. Otherwise, place the comment next to the relevant line, within an existing fork
diff hunk when possible. Never edit an upstream line just to add a marker. Avoid begin/end
markers. Move, update or remove the comment with the behavior it describes.

Put feature code in the affected area's `mixcode/` directory. Shared helpers go directly
under `mixcode/`. Put feature tests in `packages/<package>/test/mixcode/`, one file per module.
The TUI runner reads flat test paths, so use `packages/tui/test/mixcode-<module>.test.ts` there.

`UPSTREAM.json` records the upstream version the fork is based on: `url`, `tag`, `commit`,
`syncedAt`. When merging an upstream tag, update `tag`, `commit` and `syncedAt` in the same
commit as the merge. Do not add fields for branch name or commit dates; `git branch` and
`git log` already carry them.

## Tern Surface Protocol (TSP)

Interactive features run on both classic TUI and TSP (`packages/tui/src/mixcode/tsp/` and
`packages/coding-agent/src/modes/interactive/mixcode/tsp/`). Keep classic TUI working and update
TSP in the same change:

- **Native nodes and events**: project new or changed UI onto native TSP semantic nodes, actions,
  and focus (`TspRenderable` or projector + `getTspSnapshot()`/`handleTsp*`) over `rows` fallback.
- **Desktop and mobile touch parity**: cover wide/narrow, dark/light, and phone viewports
  (`estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX`); wire every visible control to a real
  action so touch users can operate every flow without hover or desktop-only shortcuts.
- **64 KiB stylesheet cap**: keep each `tsp;s` sheet single-frame under `TSP_DEFAULT_APC_LIMIT`
  (65,536 B). `MPI_TSP_STYLESHEET` (`mpi-main`) is already near that cap; place new CSS in a
  separate named or dynamic stylesheet via `compactTspCss()`.
- **Verification**: update TSP tests (`packages/coding-agent/test/mixcode/tsp-*.test.ts`,
  `packages/tui/test/mixcode-tsp-*.test.ts`); for layout or styling changes, verify real
  `tern shot` renders (dark/light, desktop and `phone`) when `tern` is installed.

## Tests

Run `./test-all.sh` for fork changes: it runs every mixcode test, one package at a time, and covers only fork test paths. It does not replace `./test.sh`, the upstream gate for the whole non-e2e suite.

## Documentation

Fork documentation lives in `docs/` at the repo root, as English files with matching `.zh.md`
translations that link to each other. Never edit an upstream-owned page for fork behavior —
`packages/*/docs/`, `packages/*/README.md`, `packages/*/CHANGELOG.md`, or `src/**/*.md`: a fork
edit there conflicts on every upstream merge. Record every divergence in
`docs/upstream-drift.md` in the same commit as the change that causes it. Record fork releases
and changes in `MIXCODE_CHANGELOG.md`, grouped by upstream base tag.

## Tooling

Use `bun` to run things: `bun run <script>`, `bun scripts/foo.ts`, and `run.sh` for the dev loop.
`run.sh` and `install.sh` install dependencies with `npm install --ignore-scripts --no-audit --no-fund`
so `node_modules` hoisting matches `package-lock.json` and writes no `bun.lock`; keep it that way.

After dependency changes, run `npm install --package-lock-only --ignore-scripts` and
`npm run install-lock:coding-agent` to update the npm locks. Run `npm run check` from a clean
checkout outside any tree containing scratch checkouts. The dependency and import checks walk
subdirectories directly.
