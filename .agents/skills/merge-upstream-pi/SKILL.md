---
name: merge-upstream-pi
description: Preview and merge an upstream earendil-works/pi release tag into this fork.
disable-model-invocation: true
---

# Merge upstream pi

Preview every sync. The report determines when to merge. With confirmation, merge into `master` and land all sync work in one merge commit. Never push. Use the user's language, including report headings and table headers.

## 1. Preview

Read [MIXCODE.md](../../../MIXCODE.md#upstream-sync) for the rules on which changes the fork keeps.

1. Read `git show master:UPSTREAM.json`. Record the base tag and commit, and the current `master` SHA. If `upstream` is missing, check `git remote -v` and add it with `git remote add upstream https://github.com/earendil-works/pi.git`.
2. Fetch the requested release (`git fetch upstream tag <tag>`). When no tag was given, run `git fetch upstream --tags` and choose the latest newer stable release. Stop if already current. Resolve the target with `git rev-parse --verify refs/tags/<tag>^{commit}`. Verify the recorded base matches its tag and is the sole result of `git merge-base --all <fork-sha> <target-sha>`. Stop on a mismatch or fetch failure. Use these exact commits throughout the preview.
3. Check mergeability without changing the original branch, index or working tree:

   - If `git merge-tree -h` lists `--write-tree` (Git 2.38+), run `git merge-tree --write-tree --name-only <fork-sha> <target-sha>`. Exit 0 means clean, 1 means conflicts. Read the messages as well as the paths: some conflicts have no unmerged file. The first output line is a tree ID, not a path. Stop on other errors.
   - On older Git, use a new temporary clone outside the repo, not the legacy three-tree comparison. From the repo root run `git clone --shared --no-checkout . <probe>`, then in that clone only:

     ```sh
     git checkout --detach <fork-sha>
     git -c rerere.enabled=false merge --no-ff --no-commit <target-sha>
     ```

     Capture the merge status and output. On exit 1, verify `MERGE_HEAD` matches the target and list unresolved paths with `git diff --name-only --diff-filter=U`. Treat a failed probe without a confirmed conflict as an error. Discard only this probe, even on failure. Never resolve, build or commit during preview.

4. Read upstream package changelogs. Compare both diffs for each shared path, even when Git reports a clean merge. Treat `// MIXCODE:` as a clue to intent, not proof of ownership. Never assume unmarked code is safe to overwrite. Include each affected constraint in the regression plan so the merge preserves and verifies the behavior, even if the implementation moves. Check renamed and removed APIs against their fork callers. Follow the [high-risk relationships](../../../docs/upstream-drift.md#upstream-sync-checks) into extracted code and include the affected scenarios in the regression plan. Review the entire fork diff for unrelated older edits.

   ```bash
   git rev-list --count <base-commit>..<target-sha>
   comm -12 <(git diff --no-renames --name-only <base-commit>..<target-sha> | sort) <(git diff --no-renames --name-only <base-commit>..<fork-sha> | sort)
   git diff --name-status -M <base-commit>..<target-sha> -- packages/ai packages/agent packages/coding-agent packages/tui scripts nix
   git diff --name-status -M <base-commit>..<fork-sha>
   git diff <base-commit>..<target-sha> -- <file>
   git diff <base-commit>..<fork-sha> -- <file>
   ```

| Area | Paths | Review and conflict handling |
|---|---|---|
| Fork-owned | `packages/*/src/mixcode/`, `packages/*/src/modes/interactive/mixcode/`, `packages/*/src/modes/interactive/components/mixcode/` | Check for incompatible fork logic. Resolve and explain changes. |
| Wiring | `interactive-mode.ts`, `keybindings.ts`, `slash-commands.ts` | Check for moved, renamed, or removed hooks. Resolve and explain each wiring change. |
| Needs review | Shared files whose MixCode changes are outside the listed wiring | Follow the resolution authorized in the preview. Ask about a conflict when the agreed scope leaves its resolution open. |
| Pure upstream | Content unrelated to MixCode, including old fork edits | Restore from the target tag in the candidate checkout. |

### Report

Print a full Markdown report in this order. Use tables where useful.

1. **Versions** — base and target tags and SHAs, fork SHA, commit count.
2. **Changelog** — table of summarized feat, fix, and other entries.
3. **Fork Impact** — changes to fork-owned code or wiring and the adaptations they may need. Mark informational changes `FYI only` and say explicitly if there is no overlap.
4. **Break Risks** — distinguish Git conflicts from compatibility risks. **Hard** means a concrete check or test would fail until adapted. **Soft** means behavior or wiring needs verification. **Free** means untouched upstream. Label predictions separately from observed failures.
5. **Optimization Opportunities** (optional) — pair fork files with upstream replacements, such as workarounds superseded by upstream work, newly exported APIs, or new hooks. Advisory until approved after the merge.
6. **Merge Work Preview** — native preview method and conflicts, hard break count, files needing manual review, regression scenarios and rough effort.

End with `Confirm: proceed? (revise / run / run-verify)` and stop.

### Confirmation

The initial invocation only starts the preview. Continue only on the latest reply:

| Reply | Action |
|---|---|
| `revise` | Change target or scope and reprint the full report and confirmation. |
| `run` | Merge. |
| `run-verify` | Merge, then verify with an independent subagent. |
| A specific tag such as `v1.2.3` | Treat as `run` for that target. |
| Reply to the post-merge optimization list | Continue at **Optimizations** without repeating the preview or merge. |

A request for release news alone authorizes only the preview.

## 2. Merge

1. Record the current `master` as `<pre-merge-head>`. If it or the target SHA differs from the approved preview, repeat the preview and confirmation. Check `git status` and flag overlap with local edits. Prepare the merge in a disposable checkout outside the repository. Verify its `HEAD` is `<pre-merge-head>` and its `<tag>` resolves to the fetched target SHA. Record the marked constraints with `git grep -nE '^[[:space:]]*// MIXCODE:' <pre-merge-head> --` before merging.
2. In the candidate checkout, run `git merge <tag> --no-ff --no-commit`. Resolve conflicts by the table above. After each resolved TS or JS file that Node can parse directly, run `node --check <file>` before resolving the next one.
3. In `UPSTREAM.json`, update `tag`, `commit` (full target SHA), and `syncedAt` (today in ISO format). Keep `url` and the existing schema. In `MIXCODE_CHANGELOG.md`, rename the current `## Unreleased — base pi <old tag>` heading to `## base pi <old tag> — <date>`, then prepend this stub above it:

   ```markdown
   ## Unreleased — base pi <tag>

   ### Added

   ### Changed

   ### Fixed

   ### Removed
   ```

4. In the candidate checkout, refresh lockfiles when dependencies changed (`npm install --package-lock-only --ignore-scripts` and `npm run install-lock:coding-agent`), then run `npm install --ignore-scripts`. Hydrate model data with the target tag's `nix/model-catalog.json` revision. Use the typed catalog URL from `nix/package.nix`, verify its SHA-256, and pass the JSON to `node packages/ai/scripts/hydrate-model-catalog.ts <catalog.json>`. Run `npm run build:offline`, then `npm run check` and `./test-all.sh`. Use the tag's generated TypeScript wrappers. If the pin is unavailable or fails verification, report the failure before choosing another input.
5. Verify the scenarios identified during preview on the merged candidate, including those with clean Git merges. Add a regression for a newly exposed fork-specific failure before fixing it. Run targeted upstream Vitest files with an isolated temporary `HOME` and clean env (matching `test.sh`, e.g. `env -i PATH="$PATH" HOME="$iso_home" TMPDIR=/tmp TERM=xterm-256color COLORTERM=truecolor`) so host credentials do not leak into provider or model-selector tests. For session lifecycle changes, cover a run that finishes behind another tab and verify its recorded output on return. Fix failures caused by the merge. If a failure also reproduces on the target tag, report it before changing upstream code. Save the check and test logs and record the candidate commit and catalog revision.
6. Stage only sync changes. Compare `git grep --cached -nE '^[[:space:]]*// MIXCODE:' --` with the pre-merge list, including clean merges. Match by behavior, not line number or count. Trace moved or rewritten markers to their new implementation. For every missing marker, explain why it disappeared and verify the behavior or show why the constraint no longer applies. Resolve any unexplained loss before committing.

   Commit with `git commit -m "feat: merge upstream pi <tag>"`. Set `PI_ALLOW_LOCKFILE_CHANGE=1` when lockfiles changed so the pre-commit hook accepts them. Review `git diff <tag> HEAD` against `MIXCODE.md`, including changes outside the incoming range. Verify both parents and exactly one line from `git log --first-parent --oneline <pre-merge-head>..HEAD`.
7. For `run-verify`, complete **Independent verification** first. In the original checkout, fetch the candidate SHA locally if it is in a separate clone. Confirm `master` still points to `<pre-merge-head>` and fast-forward it with `git merge --ff-only --no-overwrite-ignore <candidate>`. Stop and report if Git refuses. If `package-lock.json` changed in `<pre-merge-head>..HEAD`, smoke-test `env -u PI_PACKAGE_DIR bash run.sh --version` in the original checkout so local `node_modules` syncs and the launcher reports `<tag>`. Report the merge and verification results, then continue to **Optimizations**.

## 3. Independent verification

For `run-verify`, give the subagent the candidate SHA, the approved preview, the check and test log paths, and the highest-risk scenario to reproduce. Verify parity with the target, metadata, both merge parents, and the scenario result. Fix only failed items, amend into the same merge commit, and recheck until clean or blocked. Return to step 7 to update `master`.

## 4. Optimizations

After a clean merge and any independent verification, reprint the optimization list. Number entries and give the fork file, upstream replacement, benefit, and rough effort. If there are none, say so and stop. Otherwise ask which to apply and stop. Accept replies in the user's own words.

Apply only confirmed items, with minimal changes in fork-owned code. Re-run `npm run check` and `./test-all.sh`. Amend into `feat: merge upstream pi <tag>` and recheck the one-line first-parent range from `<pre-merge-head>`. Report applied items, files touched, check results, and reasons for any skipped items.
