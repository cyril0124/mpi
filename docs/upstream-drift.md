# Upstream Drift

[中文文档](upstream-drift.zh.md)

Where this fork and upstream pi disagree. Upstream's pages are never patched for fork behavior —
that conflicts on every upstream merge — so the divergence is recorded here instead, in the same
commit that causes it.

## Behavior changes

| Area | Upstream | This fork | Reason |
| --- | --- | --- | --- |
| Standalone image and clipboard assets | Photon reads WASM beside the executable; the TUI looks for native helpers beside its module, package, or executable | both also look in `PI_PACKAGE_DIR`, the extracted package root | a single-file `mpi` runs from read-only install directories without adjacent resource files |
| `install.sh` | release archives via `scripts/build-binaries.sh` | installs a standalone runtime in `<prefix>/lib/<name>/` and a wrapper at `<prefix>/bin/<name>`; `<name>` defaults to `mpi` and supports `--name` or `INSTALL_NAME` | single-machine installs can use a custom command name while keeping the runtime and wrapper names aligned |
| Distribution name | the app is `pi`; `ENV_AGENT_DIR` / `ENV_SESSION_DIR` are derived from `APP_NAME`, and the debug log is `pi-debug.log` | `piConfig.name` is `mpi`, so `--help`, the package-command help, the terminal title and runtime messages say `mpi`; `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` are pinned to their upstream names in `config.ts`, and the unsupported `update` command is not listed in `--help` | the fork installs and ships as `mpi` (see `install.sh`) without moving users' agent-dir env vars or the shared `.pi` directory |
| `app.thinking.cycle` default key | `shift+tab` | `alt+t` | `shift+tab` became `app.tab.previous` |
| Agent tabs | one session per terminal | several concurrent tabs, each with its own `AgentSessionRuntime`; returning during a response rebuilds the transcript from saved history plus the current streaming message | the live answer must remain visible and continue updating after a tab switch; see [Agent Tabs](tabs.md) |
| Manual tab order | no agent tabs | move the focused tab left or right by one or more positions, or directly to either end | the shared layout saves the order. See [Agent Tabs](tabs.md) |
| Compaction history notice | displays `Session compacted N times` when loading session history | shows it once per session per process, on startup, on a tab's first view and on branch navigation, and keeps it out of the status line's reuse chain so the next status does not overwrite it; returning to a tab that was left does not repeat it | changing tabs does not compact the session |
| Tab title synchronization | no agent tabs | ordinary tabs follow later session renames, including extension-driven renames; batch-locked titles keep their assigned names | a successful session rename must reach its tab even after it was named; see [Titles](tabs.md#titles) |
| Startup tab restore | n/a (one session per terminal) | plain interactive startup loads the active tab first, then starts [Keep alive](tabs.md#keep-alive) tabs in the background. Other tabs load on demand. Agents reads a deferred session file only when its row supplies the conversation preview. A tab waiting for a `session_start` dialog shows `[input]` on Home without blocking the queue. | Home can render before background tabs load. See [Agent Tabs](tabs.md#startup-restore). |
| Composer submit | typed text goes through the single-prompt input loop, which drains its queue to the current session | a submit captures its composer tab and session before waiting for extensions; prompts and compaction queues keep that owner, local commands mount it before dispatch, and failures restore only its empty draft; the shared queue is used only without a tab manager | switching while a submit waits must not send it into another conversation or overwrite another tab's draft; see [Agent Tabs](tabs.md) |
| `/fork` message selection | replaces the active session | opens a new independent tab after the source, with a unique `-fork` title and the selected message in its editor | the original conversation remains available beside the alternative |
| `/resume` | replaces the active session with the picked one | opens the picked session in a tab of its own, and focuses the tab that already holds it | the conversation in the focused tab stays open beside the resumed one, and two runtimes must not append to one session file |
| `/resume` extension veto | `session_before_switch` fires with reason `resume`, and an extension can cancel the replacement | a picked session mounts a new tab, so no runtime replaces its session and the veto does not run; the new tab's `session_start` carries reason `resume` | `/clone` and a tab opened for a peer skip the veto for the same reason |
| `/new` | replaces the active session with a fresh file, aborting a turn that is still running | refuses while a turn or a bash command runs, starts the replacement from the outgoing header's parent, and drops the tab's chip color along with the session | a replacement should not cut a running turn short, the two sessions stay siblings, and the chip color is keyed by session id, so a fresh session has none |
| `/reset` | no such command; the only way back to the root of a conversation is to navigate there in `/tree` | `/reset` moves the leaf back to the session root in the same file, keeping the tab, its title and every entry, which stay reachable in `/tree` | re-rooting a conversation should not mean opening the tree selector, and the abandoned branches are worth keeping |
| `/editor` | no such command; the draft reaches the external editor only through the `app.editor.external` key | `/editor` opens the same editor from slash input and from the command palette, and keeps what it writes, an emptied draft included | the draft must also be editable when the editor slot holds the palette's command text |
| Session deletion | deletes the selected session file | refuses while the owning tab has a turn or a `!` command in progress | another tab may still be writing that file |
| Deleted sessions | the file is unlinked | the file is moved to `<agent dir>/mixcode-pi/trash/` and indexed in `trash-index.jsonl` (2 GiB cap, oldest evicted first), with `/resume-trash` restoring a pick back to its original path; a move that fails falls back to the `trash` CLI and then to an unlink | a mis-typed `/delete-session` should be undoable without a backup; the trash dir is the one MixCode shares with mixcode-pi |
| Missing tab directory | no shared tabs | resolve displaced transcripts by ID, offer the launch directory on activation, and allow removing orphan tabs without loading them | a removed workdir must not trap a tab |
| `app.model.cycleForward` default key | `ctrl+p` | no default key | `ctrl+p` opens the command palette |
| `app.tab.jump` default key | no such action; `ctrl+t` toggles thinking-block visibility | `ctrl+t` opens the Tab Jump switcher, and `app.thinking.toggle` keeps its `ctrl+t` default but loses the chord to the composer's registration order | jumping to one of several agents should not mean cycling past the others; see [Agent Tabs](tabs.md#tab-jump) |
| `Escape` while a turn runs | the first press aborts the run | the first press arms a 1 s confirm window and shows `<interrupt key> again: stop`; the second press interrupts, and a turn that produced no visible output is retracted (the branch leaf rewinds to before that run's own user message and its text goes back into the composer) instead of only aborted | one accidental `Escape` should not throw away a prompt whose answer has not started, and the retracted text is worth editing rather than retyping; see [Keybindings](keybindings.md#escape) |
| Quit | `ctrl+d` exits, no confirmation | `ctrl+q` (`ctrl+shift+q` on Windows and WSL) asks first; `ctrl+d` unchanged | [Command Palette and Quit Confirmation](command-palette.md) |
| Transcript resize anchor | anchors the visible text in a fully rendered container when the width changes | the windowed fullscreen transcript reanchors the first visible message block and its within-block progress after reflow | a reader who is already scrolled up should keep reading the same conversation while the terminal is resized |
| Fullscreen transcript rendering | renders the full transcript on initial layout and caches component output for scroll-only frames | renders only the visible window (20 rows of overscan) and estimates unmeasured blocks at 4 rows; a row number is resolved against the first visible block rather than counted, and a frame that is not a scroll keeps that block on its row after its own measurements, so a repaint or a viewport-height change cannot slide the reader; an `HStack` measures no intrinsic height for a stretched child that already has one, so the side panel column cannot render the transcript whole | frame cost otherwise grows with the whole conversation, a width change would otherwise re-lay-out every message, and measuring an estimated block above the viewport renumbers every row below it |
| Transcript scrolling keys | `tui.altScreen.*` only | plus a modal surface (`/vim`, `j`/`k`/`gg`/`G`, prompt jumps with a `User Messages` preview panel) in fullscreen mode, whose Vim mode reaches the transcript ends with `app.vim.top`/`app.vim.bottom`; plain `home`/`end` stay with the composer, and upstream's `ctrl+home`/`ctrl+end` scroll the transcript; while vim mode owns input, `pageUp`/`pageDown` scroll `app.vim.pageUp`/`pageDown` instead of the viewport's full page | mouse-free reading of long conversations |
| Transcript follow on send | new output follows the end only while the viewport is already at the end, and a submit leaves a scrolled-up viewport where it is | a user message scrolls the fullscreen transcript to the end and resumes follow-end | the message just sent and the answer below it must be visible without scrolling; the send is the user's own action, where streamed output still may not take the viewport from a reader |
| Editor frame while modal | thinking/bash border color | accent border, no caret, input and submit locked | vim mode owns input |
| Zen focus mode | no such mode; upstream has no tab bar to hide | `/toggle-zen-mode` drops the chips and leaves the separator carrying the other agents' status markers, and `tab`/`shift+tab` stop switching agents while an agent tab is in zen | the chips cost a row the transcript wants back, while the bar still has to report what the other agents are doing; see [Zen Mode](zen-mode.md) |
| Compact mode | no such mode; upstream keeps a 3-row framed editor and footer | `/toggle-compact-mode` drops the tab bar to 0 rows, hides the dock footer and user-message send clocks, switches the default composer to a borderless 1-row left bar (`▎`) carrying working status, background-tab markers, short model name, context meter bar, and mode badges in a right-aligned status strip (the dock reserves 1 editor row instead of 3 while compact is on, through a `StackEntryOptions.minSize` that also accepts a function read at every layout pass), and shows a brief tab-title toast when switching tabs; extension editors keep the 1-row separator fallback | maximizes transcript area on narrow and mobile terminals |
| MixCode Home | no such surface; the transcript always shows the active session | a `home` pseudo-tab with two views sharing a top-left `[ HOME ]` / `[ Agents (N) ]` switch: a centered Home launch page (with pre-launch workdir, model and thinking pills, plus `[ Resume ]`, landed on by default on cold start without initial messages or restored conversation) and a rounded `Agents` overview (5-state grouped roster, `Board`/`Usage` segmented meters, metadata, and live conversation preview). Tern Home lists outdated extensions by name. The list header lets you fold the list or copy the update command. | [MixCode Home](home.md) |
| `left`/`right`/`up`/`down`/`enter`/`ctrl+f` | editor cursor, prompt history, submit | on agent tabs empty-composer `left` opens Agents; on Agents (which hides the bottom composer) `left` returns to Home, `up`/`down`/`right`/`enter`/`ctrl+f` select, attach, and filter; on Home `enter` launches an agent (reusing a lone untouched startup tab in the same workdir) or runs an allowlisted slash command, while `left`/`right`/`up`/`down` stay with the editor | [MixCode Home](home.md) |
| App-action keybinding handlers | a handler that matches consumes the key | a handler may return `false` to decline it; the raw key data is passed in | the Home bindings must not take `up`/`down`/`left`/`right`/`enter` from the composer, and `enter` also matches a bare newline (`ctrl+j`) |
| Prompt-history ownership | one session and editor per terminal | history belongs to the tab and is seeded after each default or extension editor mount; raw submitted inputs and parked drafts stay recallable for that tab | replacing an editor must not retain another tab's entries or discard inputs handled by extensions |
| Prompt-history recall | a recalled entry takes the caret at its start (`up`) or its end (`down`), and the arrows move the caret within a recalled multi-line entry | every recalled entry takes the caret at its end, and the arrows keep stepping between entries while one is browsed | the caret belongs where the next keystroke lands, so a recall appends instead of overwriting, and browsing must not stall on a multi-line entry |
| Empty composer | draws nothing | agent tabs hint `Describe your next change...  @ files  / commands  ← Agents · → widgets`, vim tabs list the navigation keys, and Home hints `Ask MixCode to build, fix, or explain...  @ files  / commands` framed in the pre-launch thinking colour (Agents hides the bottom composer) | Home sets its own pre-launch thinking level, and the composer states what it accepts; the two key labels are read from the configured keybindings, and the widgets half is left out in TUI modes that do not split the chat |
| Interactive console output | `console.log` and the other console methods write to the tty | painted into a bottom-centered `Notice` panel (not the transcript); `/console-history` opens the last 1,000 lines in the external editor with timestamp and emitting tab | [Console History](console-history.md) |
| Prompt editor frame | two flat rules above and below the composer | a rounded card whose top edge carries the working status, the mode badges, the tab name and the exact context usage, and whose body holds its text one column off the left border | the input area names the agent and its context without a separate header row; see [Input Dock](input-dock.md) |
| Chrome on a replaced editor | no tab bar, and an extension-replaced editor draws its own frame with no agent labels | while `setEditorComponent` supplies the editor, the rule under the tab bar carries the tab name, the ` VIM `/`· ZEN` badges and the `/context-limit` override reading | the card that names the agent and its context is gone with the editor, and the rule is painted every frame anyway; see [Input Dock](input-dock.md#replaced-editors) |
| Editor dock footer | two rows: pwd with the session name, then token and cost totals with `percent (auto)` beside the right-aligned model and thinking level, plus an extension status row when one is registered | one meta row: model, thinking and workdir, an eight-cell context meter and the git branch, then the extension status row; the model, the thinking level and the workdir answer a click, opening their pickers | the card's top edge already carries the name and the exact token counts, the model label names its provider, and the meter reads faster than a percentage; see [Input Dock](input-dock.md) |
| Meta row glyphs | the footer names the model and the thinking level as text and marks nothing else with a glyph | the meta row prefixes the model and the thinking level with a Nerd Font icon in its two full layouts, and the context meter and the git branch carry theirs; `ui.icons.mode` (`nerd`, `ascii`, `auto`) picks the alphabet, and `auto` probes the terminal | a glyph makes a field recognisable at a glance, and the ASCII fallback keeps a terminal without the font from painting boxes; see [Icons](icons.md) |
| Footer on Home | n/a (no Home surface) | Home and Agents park the dock footer; Home draws its own clickable pre-launch workdir, model, and thinking bar under the centered composer | Agents' roster already shows each agent's context, and Home has no bound session of its own |
| Working directory | fixed at startup: `--workdir`, or the process cwd; a session keeps it for its whole life | `/workdir [path]` moves the active tab onto another directory, and the meta row's workdir badge opens the picker | pointing a tab at another project should not mean restarting the agent; see [Workdir](tabs.md#workdir) |
| Extension widgets | fixed dock above/below the editor | at the chat tail by default, with a row budget and `/widgets`, since [`ui.inlineWidgets`](inline-widgets.md) defaults to on | a tall widget otherwise steals rows from the whole editor dock |
| Per-tab settings | none | `Inline widgets` also reads and writes `mixcode_settings.json`, shown in its own `MixCode` section of `/settings` | MixCode settings stay out of pi's `settings.json` and out of its section |
| Settings list rows | one flat list of settings | `SettingItem` gained an optional `section` that renders a heading row | same as above |
| `/settings` panel | pi-tui's `SettingsList` inside a bordered selector that replaces the editor area: `→` cursor, a search input box, raw `true`/`false` values, flat section headings | a centred floating panel titled `Settings`: a surface-framed list with a dim `filter: type to filter  N/N` line, a `Pi` / `MixCode` heading above each settings file's path, `›` rows with a label column and a value column, booleans shown as `On`/`Off`, the selected item's description, and one key-hint footer row | the panel reads as a surface over the work and names the file a setting lives in, and the composer keeps its draft while settings are open; picking `TUI mode` takes the panel down before switching, because a mode switch refuses while an overlay is open |
| `/settings` across tabs | one session per terminal, so there is nothing to reach | a change re-reads the settings file in every open tab and re-applies the values a session copies out of its manager; a tab that becomes focused re-reads too | one process holds several sessions, so a global row has to move them all; see [Agent Tabs](tabs.md#settings) |
| Follow-up input (`alt+enter`) | queues into the SDK follow-up queue, delivered by the agent after the run | queues host-side rounds: exclusive rounds from `/follow-up <message>`, merged rounds from `alt+enter` and `/follow-up --batch <message>`, dispatched one turn per round when idle, paused on failure until `/follow-up` resumes; a queued local command mounts its own tab first, because it executes through the shared composer | follow-up rounds need pause/resume, batch merging, and queued local commands |
| Compaction across tabs | one session, so its indicator and completion handler stay mounted | compaction keeps its reason and summary model label on a tab round trip, drives the busy dot, and places a persisted summary after retained messages and before later turns | background completion must remain visible on the originating tab |
| Manual compaction model | `/compact` accepts only custom instructions and uses the active model | `/compact [provider/modelId] [instructions]` uses the requested model only for the summary, without changing the session model or thinking level, and shows it in the working status; the leading word names a model only when the catalog resolves it or its provider is known, so a path such as `src/auth.ts` stays an instruction; compaction reason messages use accent/warning/error colors | manual summaries sometimes need a different model, and transient status should distinguish manual, threshold, and overflow compaction |
| Queued messages display | flat `Steering:`/`Follow-up:` lines under the transcript | boxed `Steer (n)`/`Follow-up (n)` previews with round numbering (`Round k · next/command ·`), `SDK ·` companions, latest-five truncation, a pause hint, and `Esc→send now`/edit hints. Cross-tab previews show the sender instead of routing instructions. Tern truncates each preview before Edit and shows the original on hover. | The preview shows dispatch order without changing the text used for editing and delivery. |
| Markdown `diff` blocks | a fenced `diff` or `patch` block colors whole lines red and green | where added lines directly follow removed lines, the two runs are diffed by word and the changed words get the theme's `toolSuccessBg` or `toolErrorBg` background, or inverse video when the theme has no color for it; a line that keeps less than a third of its letters and digits, a run over 20,000 characters, pure additions and pure deletions stay plain | the changed word is otherwise found by comparing the two runs by eye |
| Esc with queued steer texts | restores every queued message into the editor and aborts | aborts, then sends the steer queue as one immediate turn; follow-up rounds stay queued (paused) | `Esc→send now` must not promote follow-up rounds |
| Steer texts left at settle | stay in the SDK steering queue until the next submission starts a run | sent as one turn on `agent_settled` when no compaction or resume claimed the session (`scheduleSteerSettleFlush`); a post-settle handoff is left to its owner | a text queued as the last turn ended has nothing left to drain it; the tail of `flushCompactionQueue` queues its remaining steer texts that way |
| `AgentSession`/`Agent` queue API | `clearQueue()`/`clearAllQueues()` only | additive `removeQueuedMessages(kind, texts)`/`restoreQueuedMessages(kind, removed)`: exact-text dequeue (last match first) from the mirrors and the pending queues, returning queue-ordered entries for restore | flush and pop must remove specific texts, not the whole queue |
| Dequeue key (`app.message.dequeue`) | `alt+up` (`alt+q` on Windows and WSL); restores every queued message into the editor; the editor keeps `ctrl+u` for delete-to-line-start | `ctrl+u`, shared with the empty-queue vim arm (queued messages take the key first; an empty queue arms vim entry only in fullscreen mode on an agent tab, since Home covers the tab transcript and has no viewport of its own, and without one the dequeue action reports that there is nothing to restore) and consumed on an agent tab either way, so it no longer reaches the editor; with both queues queued `ctrl+u` then `s`/`f` picks one, a single queue pops its last entry into the editor, reconstructing `/follow-up` (and `--batch`) forms, and mirrored texts leave the SDK queue too | per-queue editing reads as one shortcut, and `ctrl+u` matches the queue workflow |
| Docked widget stack | no cap; the layout shrinks the slots when space runs out | the above and below slots share a row budget, cut whole rows are marked `… (widgets truncated)` | a tall widget stack otherwise squeezes the chat and the dock chrome |
| User message block | a background-filled block with the message text | the same block with the send time at the right end of its first row (`Sep 29, 9:29 PM`: short month, day, hour, and minute in the terminal's own locale), painted dim, with the body rendered narrow enough that no text can reach it | the block says when it was written, so a long conversation can be read by time without opening a session listing |
| Pointer hover feedback | no cue: lists ignore pointer motion, a message region answers clicks only, and the jump-to-end label is styled once | the cells under the pointer get a selection background and an underline (tab chips, command-palette rows, the dock meta row's model and thinking fields), a message block that answers a click is filled as one rectangle, and the fullscreen renderer tells a component when the pointer leaves it, keeps chrome under capturing overlays unlit while non-capturing overlays leave it live outside their rectangles, and drops every hover when the terminal is resized | the fork's clickable chrome needs a cue that does not move the keyboard selection or the active tab |
| Mouse drag selection | selects any cell on screen, copies the cells verbatim, paints them with reverse video, and keeps following new output during the drag | scoped to the transcript, the prompt card and the notice panel; the copied text drops a framed surface's border rows, border columns, padding column and key-hint rows; the highlight uses the theme's `selectedBg` and is dropped by a release with copy-on-select on (a release with the setting off keeps it for the copy command), and it underlines the card rows inside a block that carries the pointer cue, whose fill uses the same background; a press holds the transcript so streaming output cannot move the selected rows, and the release leaves it there when the output grew past the viewport or the user scrolled | [Mouse Selection](mouse-selection.md) |
| Extension module resolution | bun loading the built dist keeps jiti's `tryNative` (native TS import), so an extension's bare `@earendil-works/*` imports resolve from ambient `node_modules` | on Bun, first-load extension modules pre-import natively in parallel with `Bun.plugin` `build.module()` pinning `VIRTUAL_MODULES` to the running host's instances, with sequential factory registration and a jiti fallback (`moduleCache: false`, `tryNative: false`, `virtualModules`) on reload, uncached re-loads, or native import failure | keeps host singleton identity (so `ToolExecutionComponent.prototype` patches hit the rendered class) while avoiding `jiti/static` and per-extension JS transforms during startup |
| Hidden thinking | the full reasoning text when hiding is off; when it is on, the italic `Thinking...` label by default, or no block or spacing when the label is explicitly empty or whitespace-only | with hiding on, each block renders as a three-row tail that follows the stream: a `Thinking` header whose duration ticks live and freezes when the block stops growing, and the last three visual rows behind a left rail, `…`-marked when earlier content was dropped. A nonempty extension `setHiddenThinkingLabel` replaces the whole block; an empty, whitespace-only or unset label retains the tail fallback (or `Thinking...` when the preview is off or has no displayable text), rather than hiding the block. The `Thinking tail preview` row in `/settings` turns it off, and it defaults to on | the tail keeps the reasoning legible while it streams without giving the block the whole transcript |
| New-version prompt | checks `pi.dev/api/latest-version` at startup and prints an `Update Available` block with a changelog link, gated by `PI_SKIP_VERSION_CHECK` | startup skips the update prompt for pi releases | the fork reports outdated extension packages on [MixCode Home](home.md), and only there |
| Session resume | OSC 7577 reports the current session to compatible terminals. Interactive quit prints a resume hint. | OSC 7577 reports the focused, saved agent tab. Home and tabs that cannot resume safely clear the report. `MPI_PROJECT_SKILLS_ONLY` disables the report because the terminal resumes the command without that environment setting. Interactive quit clears the report and prints no resume hint. | Each terminal process can report one session. Background tabs and Home must not select a session for the user. |
| Settings overrides | `applyOverrides` layers a value onto the effective settings, and the next recomposition from the scopes (`save`, `reload`, a trust change) drops it | the override layer is kept and re-merged on every recomposition, and `clearOverrides` releases named fields | a tab's `/context-limit` narrows the compaction budgets, and a settings write in the middle of a turn would otherwise restore the full budgets without saying so |
| Batch automation | no `/batch` command and no `--batch` / `--batch-dry-run` flags; `--` always collects messages and `@file` arguments | `/batch <script> [-- <args...>]`, `--batch`, and `--batch-dry-run` run a Lua or TypeScript script that opens agent tabs; with `--batch`, `--` carries the script's arguments instead of messages, and `fengari` becomes a coding-agent dependency | scripting a fleet of agent tabs needs one entry point, and the script's arguments must reach it unparsed; see [Batch Scripts](batch-scripts.md) |
| Provider failure diagnostics | a failed request keeps only the provider-formatted `errorMessage`, so the raw exception is gone once the process ends and nothing captures its type, code or HTTP status | every built-in text adapter accepts `StreamOptions.onProviderError` and calls it with the raw exception at its terminal catch, and the interactive app installs an observer on the shared `ModelRuntime` that writes one bounded `[provider-error]` line (`provider`, `model`, `api`, up to five `{name, code, status}` nodes) into the console history | the provider's own message is what a user acts on, and what actually failed was otherwise only visible with a debugger attached; see [Provider Error Diagnostics](provider-errors.md) |
| Skill discovery | every session merges the project roots (`<workdir>/.pi/skills` and the `.agents/skills` directories from the workdir up to the git root) with the user roots (`<agent dir>/skills`, `~/.agents/skills`) | `MPI_PROJECT_SKILLS_ONLY` drops every skill the loader hands the filter with `user` scope (`<agent dir>/skills`) and every skill whose file lives outside the workdir, from the loader's `skillsOverride`, so the system prompt and the `/skill:<name>` list agree; unset leaves discovery untouched | a shared machine, an evaluation, or a per-repository checkout must be able to keep personal skills out of a project's prompt; see [Skill Isolation](skill-isolation.md) |
| Herdr pane state | no host marker and no process-wide extension channels: an extension that reports its pane to a terminal multiplexer has nothing to gate on and nothing to listen to | `main()` marks the process as MixCode (`MIXCODE ??= "1"`), and every tab's `EventBus` is registered so the host can broadcast `mpi:waiting-for-input` `{count, active}` (extension dialogs across every open tab) and `mpi:mark-done` `{reason}` (5 s after `/mark-done`) to all of them | the `mpi-herdr-report` extension needs both: a Herdr sidebar that cannot see `mpi` activity shows every pane as `unknown`. The reporter itself is not shipped by this fork; see [Herdr Pane Reporting](herdr.md) |
| Extension cache location | jiti caches transformed extensions in a `node_modules/.cache/jiti` directory beside whichever module calls `createJiti`, and under `<os.tmpdir()>/jiti` when no such `node_modules` exists; when the tmpdir fallback already belongs to another user its probe fails and it silently runs without a cache, re-transforming every extension on each boot | the extension loader and the batch executor pass `cache: resolveJitiCacheDir()`, which resolves to `<agent dir>/cache/jiti` and to `false` (no disk cache) when the agent dir cannot hold one; the shared tmpdir is never used and `TMPDIR` is left alone, and entries not written for 30 days are trimmed at most once per 24 hours | `/tmp` is not the user's own space and one user's cache can silently disable another's; the agent dir already holds this fork's other caches, and the trim keeps a persistent cache from growing forever |
| Tern Surface Protocol (TSP) rendering | interactive mode renders only cell grids via `TuiMainScreen` or `TuiAltScreen` | on terminals that answer the TSP `hello` handshake (and without `TERN_TSP=0`), `TspTerminalAdapter` + `TuiTspRenderer` render an `inline` `chat: true` surface with semantic `main` transcript nodes (`message`/`md`/`section`/`tool`/`diff`/`ansi`), a `dock` carrying the multi-tab `tabs` strip on top plus native `editor` (`edit`/`undo`/`send`) and footer `status`, MixCode Home as a `screen` surface over `inline`, WidgetPanel as inline dock widgets plus a right-side `layer` drawer, native `picker`/`prefs` for palette/tab-jump/model/session/tree/settings, and a shared projector for standard Pi components in chat, widgets and overlays. It walks containers with the stock layout, respects explicit `renderTsp()` views and keeps unsupported children as terminal rows. Clicks and taps go back to the owning component. For a terminal row Tern reports only the row, so Pi uses its middle column. Modal input fields retain focus across redraws. If a Tern `gone` event lists the active `inline` surface, the renderer rebuilds it and resumes output after rapid tab switches or resizes, keeping Home or Agents on top if open | lets `mpi` render natively in Tern via thin TSP snapshot and event adapters on shared components while falling back cleanly on standard terminals |
| `mpi ctl` tab lifecycle ops | no instance control socket or multi-tab lifecycle IPC | `mpi ctl` adds `create-tab`, `close-tab`, and `clone-tab` backed by `modes/interactive/mixcode/ctl/ctl-tabs.ts` and `TabManager.cloneTab` options (`title`, `workdir`, `focus`, `afterTabId`) | lets extensions such as `mpi-swarm` orchestrate real background agent tabs with isolated workdirs while keeping all swarm logic outside the fork |
| Background tab control and metrics | No instance registry | `set-color`, `rename-tab`, `abort-tab` and per-tab usage metrics | Scripts can manage and monitor tabs without changing focus |
| `mpi ctl` prompt origin | No control socket | Plain prompts include an origin line even without a sender title or when sent via `--continue` | History views can identify and hide automated prompts |
| `mpi ctl compact` & `/compact` guard | no instance control socket or queued compaction IPC | `mpi ctl compact [args...] [--continue <prompt>]` (backed by `modes/interactive/mixcode/ctl/ctl-compact.ts` inside `InteractiveCtlHost`) starts compaction immediately when idle or queues until turn end when busy before submitting `--continue`; `send-prompt '/compact ...'` is rejected synchronously before ACK when targeting the sender's own tab or a busy tab | prevents an active agent turn from aborting itself without resuming when compacting its own context |

A runtime reports its diagnostics once in its own tab. Extension errors received while another tab or Home is visible appear when the session is shown.

Extension dialogs use the existing per-tab interaction stacks rather than upstream's single
editor-slot stack. Closing or aborting a hidden dialog leaves the visible dialog focused, and
returning to a tab restores its pending dialogs and blocked status. The app's chrome shortcuts
(tab cycling and jump, tab open/close, palette, quit) answer above a dialog on either surface: a
capturing overlay that holds focus, and a dialog in the editor slot of the tab on screen, unless
another capturing overlay is stacked above it. Cross-tab coverage lives in
`packages/coding-agent/test/mixcode/extension-dialog-stack.test.ts`, the shortcut routing in
`packages/coding-agent/test/mixcode/extension-dialog-shortcuts.test.ts`; the upstream dialog tests
use a host backed by the fork controller.

## Outdated upstream pages and source copy

Deliberately left unpatched:

| Page | Upstream text | Reality |
| --- | --- | --- |
| `packages/coding-agent/docs/session-format.md:20` | "When available, pi uses the `trash` CLI to avoid permanent deletion" | `/delete-session` and the selector move the file into `<agentDir>/mixcode-pi/trash/`; the `trash` CLI only runs when that move fails |
| `packages/coding-agent/docs/usage.md:92` | `/debug` writes its output to `pi-debug.log` | the file is `mpi-debug.log`, since the debug log name follows `APP_NAME` |
| `packages/coding-agent/docs/cli-integration.md:95` | `piConfig.name` affects "the CLI banner, configuration paths, and derived environment variable names" | the fork pins the env var names to `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, so `piConfig.name` no longer changes them |
| `packages/coding-agent/docs/usage.md:49` | "Press `Shift+Tab` to cycle through supported levels" | the cycle key is `alt+t` |
| `packages/coding-agent/docs/keybindings.md:155` | `app.thinking.cycle` defaults to `shift+tab` | it defaults to `alt+t` |
| `packages/coding-agent/src/experimental/micro/README.md:30` | "Shift+Tab: cycle the current model's supported thinking levels" | micro's status line reads the live binding; only this hardcoded text is wrong |
| `packages/coding-agent/docs/keybindings.md:152` | `app.model.cycleForward` defaults to `ctrl+p` | no default key; `ctrl+p` is `app.palette` |
| `packages/coding-agent/docs/models.md:33` | "`Ctrl+P` cycles through available models" | `ctrl+p` opens the command palette; only `shift+ctrl+p` still cycles, and only back to the previous model |
| `packages/coding-agent/docs/custom-provider.md:102-105` | the custom-provider instrumentation checklist names `options.onPayload`, `options.onResponse` and the abort signal only | a provider that catches a request failure must also call `options.onProviderError(error, model)`; see [Provider Error Diagnostics](provider-errors.md) |
| `packages/coding-agent/src/cli/args.ts:303` (source copy) | the `--models` help says "patterns for Ctrl+P cycling" | `ctrl+p` opens the command palette; the cycle key is `shift+ctrl+p` (`alt+p` on Windows and WSL) |
| `packages/coding-agent/docs/slash-commands.md:30` | `/compact [instructions]` | the fork also accepts a leading `provider/modelId` that runs only the summary on that model; a leading word that is not a known provider or model is instruction text |
| `packages/coding-agent/docs/compaction.md:41` | "trigger manually with `/compact [instructions]`" | same: the summary model can be named before the instructions, and a path at the front stays part of the instructions |
| `packages/coding-agent/docs/environment-variables.md:85` | `PI_SKIP_VERSION_CHECK` disables the `pi.dev` latest-version request | MixCode skips the startup query |
| `packages/coding-agent/docs/usage.md:23` | "Press `Ctrl+T` to show or hide thinking blocks" | `ctrl+t` opens Tab Jump; `app.thinking.toggle` keeps the same default but the composer declines it behind the jump handler |
| `packages/coding-agent/docs/keybindings.md:157` | `app.thinking.toggle` defaults to `ctrl+t` | the same key belongs to `app.tab.jump`, which the composer registers first; the toggle is reachable only after a rebind |
| `packages/coding-agent/docs/settings.md:79` | `fullscreenExitOutput` set to `resume-hint` selects "only a session resume hint" as the exit output | the value still suppresses the transcript on exit, and nothing is printed in its place |

Those pages also never list the tab keybindings and tab slash commands — `/jump` and its `ctrl+t`
chord included; [Agent Tabs](tabs.md) is the source of truth for those. Every binding the fork rebinds
or adds, on every surface, is collected in [Keybindings](keybindings.md).

## Upstream sync checks

Use these checks when the corresponding upstream code changes, even if Git merges it cleanly. Check the behavior in the candidate, not just the file that changed.

| Upstream change | MixCode behavior to verify |
| --- | --- |
| Session replacement or model disposal | In `shared-model-runtime.ts`, two tabs can share one runtime. Switch one from directory A to B and back. The other must still answer. Retire the runtime only after the last user leaves, and finish pending credential writes on exit. |
| Turn events, shell commands or compaction | Check `tab-ui-handover.ts` and `tsp/chat-projector.ts`. Finish a turn behind another tab. On return, the recorded answer and shell output appear once, with any summary after the retained messages. |
| Extension loading, dialogs or external editing | Check the Bun loader with Unicode spaces in a path. Reopen a covered dialog after a theme change in `extension-ui-controller.ts`. Verify that both classic TUI and TSP restore focus and the edited draft. |
| Commands, completion or settings | Check `command-list.ts`, the Home launcher and native TSP pickers. Continue an `@` search inside a selected directory. Change a setting and check a previously hidden tab. |
| Layout, scrolling or frame scheduling | Check `child-at-row.ts` and `windowed-transcript.ts`. Resize during streaming and drag selection, then click a nested row. Check that TSP keeps accepting input and sending updates. |

## Upstream files modified by this fork

Each one is a potential conflict point, so edits are kept down to the wiring that calls into `mixcode/` code:

- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`: wiring for the fork-owned
  `TabController`, `ExtensionUiController`, `ForkCommands`, `TurnController`, `TabUiHandover`,
  `TabExtensionLoader`, and tab layout save/load actions (`/save-tabs`, `/load-tabs`, and the
  save-before-close prompt in `/close-all-sessions`).
  Command recognition and displaced draft ownership live in `ForkCommands`; retract markers and
  failure/settle reactions live in `TurnController` at explicit event checkpoints. `TabUiHandover`
  owns transcript caching/warming, serialized switching, bind deduplication and deferred resource
  mounting (with bounded LRU retention and `DeferredTranscriptHistory` tail-first materialization
  wired into `WindowedTranscript`). `TabExtensionLoader` owns per-tab temporary extension loading,
  turn-boundary queueing, and rollback. Home/transcript rendering, session extension setup and core status rendering retain
  host integration. `ExtensionUiController` owns per-tab dialogs, chrome, widgets, custom editors,
  input subscriptions, and the process-wide waiting-for-input count. The `--batch` startup wire
  (`initialBatch`, plus the abort that fails the command when the script cannot load), the thin
  `InteractiveCtlHost` / `registerTabEnvProvider` hooks for `mpi status` and `mpi ctl`, and the
  `notifySessionBashStart` / `notifySessionBashEnd` calls in `handleBashCommand()` for
  extension-intercepted `!` / `!!` runs also live here.
- `packages/coding-agent/src/core/agent-session-runtime.ts`: the runtime factory accepts the
  project trust context that a tab resumed into another workdir supplies. Tabs in the same workdir
  and agent directory share a model runtime. Changing workdir or closing a tab releases its share;
  the last user retires the runtime and removes it from the cache.
- `packages/coding-agent/src/config.ts`: `ENV_AGENT_DIR` / `ENV_SESSION_DIR` are pinned to the `PI_*` names instead of following `piConfig.name`
- `packages/coding-agent/src/utils/photon.ts`: find extracted Photon WASM through `getPackageDir()`
- `packages/tui/src/native-module-path.ts`: try native helpers in `PI_PACKAGE_DIR` before package and executable fallbacks
- `packages/coding-agent/src/modes/interactive/components/status-indicator.ts`: summary model label and reason-specific message colors
- `packages/coding-agent/src/modes/interactive/components/session-selector.ts`
- `packages/coding-agent/src/modes/interactive/components/custom-editor.ts`
- `packages/coding-agent/src/modes/interactive/components/extension-selector.ts`: the `keyShortcuts` option and the `y`/`n` shortcut arm on extension selectors
- `packages/coding-agent/src/core/keybindings.ts`
- `packages/coding-agent/src/core/slash-commands.ts`: fork slash commands including `/save-tabs`, `/load-tabs` and `/keep-alive`. The interactive host forwards tab menu actions and starts background restore after layout sync starts. `mixcode/multi-tab/` stores the opt-in by session ID and binds extensions without activating the tab.
- `packages/coding-agent/src/core/agent-session-services.ts`: accepts an optional `createResourceLoader` factory (for `CachedResourceLoader`) and `skipModelRuntimeRefresh` to skip redundant offline `modelRuntime.refresh({ allowNetwork: false })` calls on a shared `ModelRuntime` when no extension registered providers
- `packages/coding-agent/src/core/resource-loader.ts`: `addExtensionPaths` and `removeExtensionPaths`
  on `ResourceLoader` / `DefaultResourceLoader` for temporary per-tab local extension reloads and
  rollback without mutating `settings.json`
- `packages/coding-agent/src/core/extensions/types.ts`, `packages/coding-agent/src/core/extensions/index.ts`:
  optional `isTsp` flag on `ExtensionUIContext`, `ToolRendererResolveContext`, and the optional third `context` argument on `ToolRendererResolver`
- `packages/coding-agent/src/core/extensions/runner.ts`: reserves the MixCode palette and quit shortcuts, and forwards optional `ToolRendererResolveContext` through `resolveToolRenderers()`
- `packages/coding-agent/src/modes/interactive/chat-viewport.ts`
- `packages/coding-agent/src/main.ts`: the `status`/`ctl` CLI subcommand dispatch before `MIXCODE_PID` is overwritten, the `MIXCODE` host marker, the host pid in `MIXCODE_PID`, direct pre-load of the active persisted tab via `resolveStartupRestoreSession`, the shared `ResourceDiscoveryCache` and `skipModelRuntimeRefresh`, skipping the extra session context build when there are no scoped models, the per-tab `EventBus` registration, and the `--batch` invocation that reaches the interactive mode as `initialBatch` or the dry-run plan
- `packages/coding-agent/src/core/session-manager.ts`: `getDefaultSessionDirPath` is exported
- `packages/coding-agent/src/index.ts`: re-exports `getDefaultSessionDirPath` and `ToolRendererResolveContext` for embedders
- `packages/coding-agent/src/core/agent-session.ts`: request-scoped manual compaction model, the claim that marks compaction active before it aborts the running turn, the steering and follow-up queue splice, `resetLeafToRoot()` for `/reset`, `syncCacheWarmingMode()` (the warming reconcile without the settings write), the one-line `applyBashTabEnv` call that brackets per-tab `MIXCODE_TAB_TITLE` / `MIXCODE_FOCUSED_TAB_TITLE` around the winning `bash` tool, and the `notifySessionBashStart` / `notifySessionBashEnd` calls in `executeBash()` that feed multi-tab working status without altering `AgentSessionEvent`
- `packages/coding-agent/src/core/settings-manager.ts`: a retained override layer (`applyOverrides`
  keeps its overrides across scope recompositions, and `clearOverrides` releases named fields)
- `packages/coding-agent/src/core/extensions/loader.ts`: delegates first-load Bun extension pre-warming and import to `core/mixcode/bun-native-extension-loader.ts`, disables jiti `tryNative` on Bun fallback paths while routing bun-dist imports through `virtualModules`, and hands jiti the fork-owned `resolveJitiCacheDir()` as its `cache` option
- `packages/coding-agent/src/modes/interactive/tui-renderer.ts`: forwards the host's copy callback and selection options to the alternate screen, and the page-key predicate vim mode uses to keep `pageUp`/`pageDown` for its own 10-row scroll
- Fork panels use the upstream `toolPendingBg` background token; theme tokens and the generated
  theme schema need no fork extension for panel backgrounds.
- `packages/coding-agent/test/extensions-runner.test.ts`
- `packages/coding-agent/test/interactive-tui.test.ts`: upstream copy assertions follow the fork's
  toast behavior; the fork-only selection-copy handover scenario lives in `test/mixcode/clipboard.test.ts`,
  the status-spacing hosts supply `homeSelection`, and the external editor test uses the same
  terminal handover as `/editor`
- `packages/coding-agent/src/modes/interactive/tui-renderer.ts`: underlines the jump-to-end label while the pointer is over it
- `packages/coding-agent/src/modes/interactive/components/tool-execution.ts`, `assistant-message.ts`,
  `compaction-summary-message.ts`, `branch-summary-message.ts`, `skill-invocation-message.ts`: clickable regions use the fork's `HoverRegion`, since the bundled `MouseRegion` draws no highlight
- `packages/ai/src/types.ts`, `packages/ai/src/api/simple-options.ts`, the ten `packages/ai/src/api/*`
  text adapters and `packages/ai/src/providers/faux.ts`: the `onProviderError` stream option, its
  `streamSimple` forwarding, and the one-line `notifyProviderError` call at each terminal catch
- `packages/coding-agent/src/modes/interactive/components/user-message.ts`: the send time at the right end of a message's first row
- `packages/ai/src/api/openai-responses-shared.ts`: records the model name the server reports in a
  Responses stream onto `AssistantMessage.responseModel`
- `packages/ai/src/api/anthropic-messages.ts`, `packages/ai/src/api/openai-completions.ts`: record the
  reported model through the same helper as the Responses adapter, so the overwrite rule has one definition
- `packages/agent/src/agent.ts`: the steering and follow-up queue APIs
- `packages/tui/src/components/editor.ts`, `packages/tui/src/editor-component.ts`: `setHistory` replaces a whole prompt history, a recalled entry takes the caret at its end, and `cursorVisible` hides the caret of a locked editor
- `packages/tui/src/layout-node.ts`: the `WindowedLayoutNode` arm of the `LayoutNode` union, and
  `ScrollLayoutState.consumeRelativeScrollDelta`, which hands a windowed child the rows a
  `scrollBy` requested since the last layout pass
- `packages/tui/src/mixcode/windowed-node.ts`: the windowed layout state and the scroll line provider,
  with `renderWindow`'s `relativeDelta` argument a content-anchored relative move resolves
- `packages/tui/src/components/settings-list.ts`: the optional `section` heading row on `SettingItem`
- `packages/coding-agent/src/modes/interactive/components/settings-selector.ts`: the `MixCode` section entries, the `Fullscreen exit output` description, and the `onSettingsChanged` hook the panel calls after a setting changes, including the Notices submenu
- `packages/coding-agent/src/modes/interactive/theme/theme.ts`: the `getSettingsListTheme` section heading style, and the `getMarkdownTheme` highlighter that passes `diff` blocks through `mixcode/markdown-diff-words.ts`
- `packages/tui/src/layout.ts`: windowed scroll child, the line provider carried on a scroll box, the
  `honorOffset` argument a suspended scroll view passes to its windowed child, the relative-delta
  handoff to the same child, and the `HStack` intrinsic-height measurement skipped for a stretched
  child of a known height
- `packages/tui/src/mixcode/layout-queries.ts`: `getComponentBox`, the scroll line provider lookup, and
  the materialized-line query
- `packages/tui/src/components/scroll-view.ts`: `setFollowSuspended` / `isFollowSuspended` /
  `resumeFollowEnd`, so a pointer gesture can hold the rows it is selecting over;
  `syncContentHeight`, so a caller that measured a windowed child outside layout can update the
  range before `scrollTo`; and the relative `scrollBy` delta it accumulates for its windowed child,
  cleared by absolute jumps and ignored on a standstill only when nothing is pending
- `packages/tui/src/components/box.ts`: `componentAtRow`, so a row inside a padded card resolves to the
  child that painted it (the descent a host walks to find the component a transcript row belongs to)
- `packages/tui/src/tui.ts`: the overlay mouse dispatch reports the overlay it hit, so a point
  outside it can be told from a point on it; `Container.componentAtRow` so a host can resolve a row to
  the component that painted it, `hasCapturingOverlay`, `injectInput`, `renderLiveSurface`,
  `renderVisibleOverlays`, and the overlay rect lookup the surface resolver needs
- `packages/tui/src/mixcode/selection-types.ts`: the `TuiSelectionOptions` contract (including
  `clearOnRelease` and a `highlight` handed the painted line)
- `packages/tui/src/mixcode/child-at-row.ts`: the row-to-child hit test `Container` and `Box` share
- `packages/tui/src/mixcode/settings-sections.ts`: the section-heading row plan the list renders and
  hit-tests against
- `packages/tui/src/tui-alt-screen.ts`: reads content lines through the provider; selection reads
  only its requested rows so measuring offscreen history cannot invalidate the pointer's row coordinates;
  public `scrollToPrompt` (which syncs the materialized line count before `scrollTo`);
  an `onCopyResult` option lets the host confirm a clipboard write instead of the screen's own flash,
  and reports the copied text as a grapheme count; tracks the hovered component so the next move
  elsewhere, an overlay, or a pointer capture can send it a leave event; `scrollToEndIndicator`
  receives whether the pointer is over the label; a `selection` option scopes the drag to host surfaces
  and takes the host's text cleanup, style and release clearing; a `shouldDeferPageKeys` predicate hands
  `pageUp`/`pageDown` to the focused component while a modal surface owns input, so the vim page action
  scrolls its 10 rows instead of a viewport page; `renderLiveSurface` delegates to
  `packages/tui/src/mixcode/alt-screen-surface.ts` so off-band screen dumps capture the viewport layout
  rather than collapsing flex children in `VStack.render`
- `packages/tui/src/mixcode/text-metrics.ts`: `countGraphemes`, so the coding-agent toast can report
  a copy in the same unit
- `packages/tui/src/index.ts`: exports for the windowed node, mouse dispatch, the grapheme counter and
  the image-line predicate, and the selection options
- `packages/coding-agent/src/cli/args.ts`: `--batch` argument separation and help for MixCode commands (`status`, `ctl`, `--batch`)
- `packages/coding-agent/test/keybindings.test.ts`, `packages/coding-agent/test/interactive-mode-compaction.test.ts`: the queue bindings and the compaction paths
- `packages/coding-agent/test/interactive-mode-status.test.ts`: the `showExtensionCustom` case gives its
  hand-built host the per-tab interaction registry the dialog methods read
- `scripts/build-coding-agent-bundle.mjs`: `fengari` remains external in the bundle and is allowed
  as a runtime package for Lua batch scripts
- `packages/coding-agent/test/package-command-paths.test.ts` and `packages/coding-agent/test/resource-loader.test.ts` use `APP_NAME` in fixtures and output assertions for the fork executable.
- `packages/coding-agent/test/interactive-mode-startup-input.test.ts`: the hand-built submit host
  supplies the Home attachment and session-binding gates required before input dispatch
- `packages/coding-agent/test/suite/regressions/4167-thinking-toggle-pending-tool-render.test.ts`:
  the test host provides the response-model notice callback used by transcript rendering
- `packages/coding-agent/test/suite/regressions/5080-signal-shutdown-extension-cleanup.test.ts`: covers signal and interactive shutdown order and checks that quitting a persisted session omits the single-session hint
- `packages/tui/src/tui.ts`, `packages/tui/src/index.ts`, `packages/tui/src/components/cancellable-loader.ts`,
  `packages/tui/src/components/editor.ts`, `packages/tui/src/components/input.ts`, `packages/tui/src/components/select-list.ts`:
  protected overlay-stack and terminal-ownership hooks for `TuiTspRenderer`, TSP exports, `CancellableLoader.cancel()`, and TSP snapshot/edit/selection adapters on `Editor`, `Input`, and `SelectList`
- `packages/tui/src/mixcode/tsp/input-demux.ts` keeps a local 24 MiB limit for TSP input and 2 MiB per OSC 5522 packet. Unknown TSP verbs and oversized payloads stay out of the keyboard stream.
- `packages/coding-agent/src/modes/interactive/mixcode/tsp/chat-projector.ts` adds a `{ }` action to built-in and custom tools with arguments. Grouped reads show an array in call order. It formats the full arguments as JSON only when opened. `style.ts` keeps the action accessible when Tern replaces the tool header with a work summary.
- A tool definition may provide a synchronous `renderTspSummary(args, { details, isPartial, isError })` returning `{ target: string, meta?: readonly string[] }`. The target and up to four metadata labels are single lines limited to 120 characters each. Missing, invalid or throwing summaries fall back to the argument preview. Replay uses the currently loaded definition, so read only the supplied arguments and result details, not live workspace state.
- Tern chat tabs share a pane. On a switch, `packages/tui/src/mixcode/tsp/inline-scroll.ts` reads the pane offset through a scroll-driven CSS timeline and a native `scroll` report. It restores that offset after the first draw, unless the tab was following the end or has an explicit jump. Positions stay in memory only.
- Tern chat folds multiline notices after the first line. Errors open by default, and tables keep their fixed-width layout.
- The Tern composer shows context usage and capacity on its top edge. Click or tap the meter for the full token estimate and the auto-compaction threshold. Capacity stays on the right. The usage percentage moves aside when it would overlap the threshold marker. Turning off auto-compaction hides the marker.
- Tern Vim mode keeps highlighted user messages below the tab bar and lets the confirm key toggle long messages.
- `packages/coding-agent/src/modes/interactive/mixcode/tsp/keep-awake.ts`: after a local Tern TSP connection, MixCode requests `keep-awake` for the current pane so extension timers can run. On normal exit it releases only an exemption it enabled. SSH and tmux sessions are excluded.
- `packages/tui/src/components/{image,loader,markdown,settings-list,text}.ts`: snapshots for generic TSP projection. The settings snapshot also exposes the existing actions. `mixcode/tsp/` owns popup state and keyboard routing; classic rendering and key handlers do not depend on this state.
- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`, `packages/coding-agent/src/modes/interactive/tui-renderer.ts`:
  TSP renderer upgrade, `InteractiveModeTspHost` wiring, `isTsp` forwarding to `ExtensionUiHost` and tool renderer resolution, native picker hooks, composer image paste plumbing, and suspend/resume ack draining (TSP suspend tests live in `packages/coding-agent/test/mixcode/tsp-suspend.test.ts`)
- `packages/coding-agent/src/modes/interactive/components/bash-execution.ts`, `bordered-loader.ts`, `extension-editor.ts`, `extension-input.ts`, `extension-selector.ts`, `login-dialog.ts`, `oauth-selector.ts`, `settings-selector.ts`, `settings-submenu.ts`, `trust-selector.ts`:
  read-only `getTspSnapshot()` and `handleTsp*()` dialog adapters for native TSP projection
- `packages/coding-agent/src/extensions/llama/ui.ts`, `packages/coding-agent/src/extensions/mcp/ui.ts`:
  thin `TspRenderable` state hooks on `LlamaView` and `McpManagerView` delegating native overlay projection and event handling to `packages/coding-agent/src/extensions/mixcode/llama-ui-tsp.ts` and `mcp-ui-tsp.ts`
- `AGENTS.md`: pointer to `MIXCODE.md` and TSP coverage requirement for interactive UI changes
- `packages/coding-agent/package.json`, `package-lock.json`, `packages/coding-agent/install-lock/package-lock.json`, `scripts/npm-audit.mjs`:
  `piConfig.name: "mpi"`, `fengari` dependency for Lua batch scripts, lockfile updates, and the `sprintf-js` advisory allowlist entry scoped to `fengari`
- `packages/coding-agent/schemas/keybindings.schema.json`: schema properties for MixCode keybindings
- `packages/tui/src/components/stack.ts`: callable `minSize: () => number` so layout floors track live component state
- `packages/ai/src/api/azure-openai-responses.ts`, `bedrock-converse-stream.ts`, `google-generative-ai.ts`, `google-interactions.ts`, `google-vertex.ts`, `mistral-conversations.ts`, `openai-codex-responses.ts`, `openai-responses.ts`, `pi-messages.ts`:
  one-line `notifyProviderError` calls inside terminal error catches (alongside `anthropic-messages.ts`, `openai-completions.ts`, and `providers/faux.ts`)
- `packages/coding-agent/test/assistant-message.test.ts`, `packages/coding-agent/test/interactive-mode-extension-dialogs.test.ts`, `packages/coding-agent/test/suite/regressions/5943-session-start-notify.test.ts`, `packages/coding-agent/test/suite/regressions/startup-session-rebind-duplicate-subscription.test.ts`:
  fork empty-label hidden-thinking fallback assertion, per-tab extension dialog test host fields, and `takeUnreportedDiagnostics` / `showRuntimeDiagnostics` stubs on session rebind contexts
- `packages/tui/test/editor.test.ts`, `packages/tui/test/editor-history-keybindings.test.ts`:
  end-of-entry cursor assertions matching MixCode's multi-line prompt history navigation

The fork also adds keys to upstream's `keybindings.ts` — the `app.palette.*` bindings the command
palette answers, the `app.workdir.*` bindings the workdir
picker answers, the `app.queueEdit.*` ones the queued-message editor answers, and the `app.tab.jump`
/ `app.tabJump.toggleNonIdle` pair the Tab Jump overlay answers — while
`core/mixcode/multi-tab/tab-manager.ts` and `tab-state.ts` are fork-owned.

## Paths that exist only in this fork

These paths belong to MixCode. An upstream addition at the same path still needs review.

- `MIXCODE.md` — fork rules
- `MIXCODE_CHANGELOG.md` — fork change log
- `UPSTREAM.json` — upstream version the fork sits on
- `.agents/skills/` — fork-local agent skills, including [manual TUI demos](../.agents/skills/mixcode-manual-e2e/SKILL.md)
- `docs/` — this directory
- `test-all.sh`, `run.sh`, `install.sh` — fork test runner, dev launcher, and local installer
- `packages/*/src/**/mixcode/`, `packages/*/test/mixcode/`, `packages/tui/test/mixcode-*.test.ts` — fork code and its tests
- [`packages/coding-agent/src/core/mixcode/multi-tab/mixcode-state.ts`](../packages/coding-agent/src/core/mixcode/multi-tab/mixcode-state.ts):
  canonical session-ID replacement copies valid title, color, workdir, and title-lock metadata
  before publishing membership, and maps `activeSessionId` to the destination. Existing destination
  keys win, including explicit empty, `null`, or `false` values. An unread source marks a destination
  unread only if it was not already in the open-tab set; an already-open destination keeps its
  read/unread decision. Source metadata aliases and unknown fields are retained, with no stored-format
  change. The state lock precedes the open-tabs lock; both share the original 5-second lock-wait
  budget, not a wall-clock limit including filesystem I/O.
