# Instance Registry, `status`, and `ctl`

[中文文档](instance-registry.zh.md)

Each interactive MixCode host publishes a per-host instance snapshot and a Unix domain control socket so external scripts and peer agents can inspect live tabs or drive them without switching focus.

## On-Disk Layout

Files live under `<agentDir>/mixcode-pi/instances/<hostname>/`:

- `<pid>.json` — atomic JSON snapshot (`version: 1`) refreshed every 5 seconds with `pid`, `workdir`, `activeTabId` (active tab `sessionId` or `"home"`), fixed `createdAt`, heartbeat `updatedAt`, and open tab states (`status`, `unreadDone`, `waitingForInputCount`). Tabs still binding extensions report `"Not Ready"`.
  Optional fields per tab: `lastTool` (tool name only), `tokensTotal`, `cost`, and `contextPercent`.
- `<pid>.sock` — Unix domain socket (`mode 0600`) carrying newline-delimited JSON requests/responses.

Host-scoping prevents PID collisions when `<agentDir>` sits on a shared NFS home directory. Instances older than 15 seconds or whose PID fails `kill(pid, 0)` are ignored and cleaned up asynchronously on startup. If `<pid>.sock` disappears or fails, the heartbeat attempts to recreate it and warns at most once per outage.

## `mpi status`

```text
mpi status [--json] [--workdir <path>]
```

- Lists live instances and tabs on the current host.
- Reads session transcript mtime on demand (`createSessionActivityReader`) for `LAST` / `lastActivity`; `mpi ctl` skips transcript stats.
- Distinguishes Home focus (`focus: home` / `"focus": "home"`) from a tab literally named `home` (`*` marker / `"focus": "tab"`).

## `mpi ctl`

```text
mpi ctl [--pid <n> | --workdir <path>] [--tab <title> | --session <id>] [--focus] [--json] <command>
```

Target selection:
- Instance precedence: explicit `--pid` / `--workdir` > `MIXCODE_PID` env (inherited by agent `bash` children) > current working directory.
- Tab selection: `--tab <title>` and `--session <id>` (`home` for Home) are mutually exclusive and **do not change UI focus** by default. Pass `--focus` alongside `--tab` or `--session` to switch UI focus before executing. Omitting both targets the live UI focus.

Commands:
- `last-message --role <user|u|assistant|a>`, `last-tool` (optional `--from <n> --to <m>`, 1-based from newest)
- `wait [--timeout <sec>]` (default 60s; `0` checks once)
- `dump-screen [--ansi] [--width <n>]` (uses live TUI viewport for implied focus / `--focus`, and offscreen tab transcript + widgets or Home surface otherwise; overlays default to a 100-column minimum width)
- `send-keys [-l|--literal] [key...]` (tmux-style keys; without `--focus`, drives a waiting tab dialog or appends `draftInput` + Enter)
- `send-prompt [--expect-response] [text...]` (reads stdin when text is omitted or `-`; non-command prompts include sender origin when `MIXCODE_TAB_TITLE` is set; refuses `/compact` when targeting the sender's own tab or a busy tab so it cannot abort the active turn without resuming)
- `compact [provider/modelId] [instructions] [--continue <prompt>]` (compacts the target tab using the same optional `provider/modelId` from `mpi --list-models` and instructions syntax as `/compact` without stealing focus; starts immediately when idle, or returns `queued: true` when streaming/compacting and runs at the turn boundary followed by the optional `--continue` prompt)
- `load-extension <path...> [--continue <prompt>]` (adds local file or directory extension paths to the target tab only without changing `settings.json`, then reloads that tab without stealing focus; when the tab is streaming or compacting, returns immediately with `queued: true` and runs the reload plus optional `--continue` prompt once the current turn settles; rolls back added paths if loading fails)
- `create-tab [title] [--title <title>] [--cwd <path>] [--after-session <id>]` (creates a new tab in the background by default, or focused with `--focus`, with its own working directory and placement after `--after-session`)
- `close-tab` (requires `--tab` or `--session`; closes the target tab without stealing focus and refuses to close the last tab or a busy tab)
- `clone-tab [title] [--title <title>] [--cwd <path>] [--after-session <id>]` (clones the targeted tab's conversation into a new sibling tab, background by default or focused with `--focus`)
- `set-color <color|clear>` sets the tab color or clears it with `clear`.
- `rename-tab <title>` renames the tab. Alternatively, pass `--title <title>`.
- `abort-tab` stops the target tab’s current turn.

These three commands preserve focus even with `--focus`.

Output formats:
- Text mode (default): outputs over 8192 bytes for `last-*` and `dump-screen` are truncated to a 4096-byte UTF-8 tail and written in full to `/tmp/mpi-ctl-<pid>-<command>-<ms>.txt` (`mode 0600`).
- JSON mode (`--json`): supported on all `ctl` commands. Emits complete, untruncated JSON on stdout (`{ ok, op, pid, tab, session, ... }`, with `role` and `messages[]` for `last-message`, `tools[]` for `last-tool`, `status`/`timeout`/`timedOut` for `wait`, `width`/`text` for `dump-screen`, `status`/`queued`/`continued` (plus optional `modelRef`) for `compact`, `status`/`paths`/`queued`/`continued` for `load-extension`, and `workdir` for `create-tab`/`close-tab`/`clone-tab`/`set-color`/`rename-tab`). `close-tab` also returns `closed`. `abort-tab` returns an acknowledgement. On errors, emits `{ ok: false, ..., error }` to stdout and exits with status `1`.

For `send-prompt` without a sender title and for `--continue`, the first line of a plain prompt is ``This prompt came via `mpi ctl`, not from the human user.`` Commands starting with `/` or `!` receive no header.

## Per-Tab Bash Environment

Agent `bash` tool invocations (built-in or extension overrides) receive `MIXCODE_PID`, `MIXCODE_TAB_TITLE`, and `MIXCODE_FOCUSED_TAB_TITLE` (omitted when Home is focused). The per-tab titles are bracketed synchronously around `bash` tool dispatch and never leak to user `!` shells or concurrent tabs.
