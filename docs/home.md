# MixCode Home

[中文文档](home.zh.md)

MixCode Home is the landing surface of the fork, split into two views that share a fixed top-left
badge switch (`HOME` and `Agents (N)`):

- **Home**: a centered launch page with pre-launch workdir, model, and thinking controls, plus
  `[ Resume ]`. A cold start without initial messages, `--batch`, or a restored conversation lands
  here.
- **Agents**: the overview roster listing every open agent tab with a preview of the selected
  agent's conversation and `+ New session` / `[ Resume ]` actions.

Both views sit behind the `home` pseudo-tab in the tab cycle; neither owns a session or runtime of
its own.

## Getting there

| From | Action | Result |
| --- | --- | --- |
| An agent tab | `left` with an empty composer | Agents opens with that agent selected |
| Agents | `left` with an empty composer, or click `[ ← Home ]` / `Home › AGENTS` | Returns to Home |
| Home | Click `[ Agents (N) ]` | Opens Agents (disabled when no agents exist) |
| Any tab | `tab` / `shift+tab` | Cycles `[Home, ...agents]` and wraps, unless the focused agent is in [zen mode](zen-mode.md) |
| Agents or any agent tab | Click the `MixCode Home` / `Home › AGENTS` chip | Opens Home. With Home already focused the same click opens [Tab Jump](tabs.md#tab-jump) instead |

`left` does nothing while the composer holds text: the key belongs to the editor then, so cursor
movement keeps working.

## The page

Home centers a 3-row block `MIXCODE` hero logo above the composer card (`New agent`), a clickable
pre-launch bar (`workdir`, `model`, `thinking`), and `[ Resume ]` beneath the top-left ` HOME ` /
`[ Agents (N) ]` badges. When the card width drops below 47 columns, the vertical budget is tight,
or an inline selector expands the editor slot, the logo degrades to a single `MixCode / HOME` line;
ultra-cramped viewports hide the header to keep the editor visible:

```text
   HOME   [ Agents (2) ]                                             MixCode v1.8.0

                █▄ ▄█  ▀█▀  ▀▄ ▄▀  ▄▀▀▀▄  ▄▀▀▀▄  █▀▀▀▄  █▀▀▀▀
                █ █ █   █     █    █      █   █  █   █  █▀▀▀
                █   █  ▄█▄  ▄▀ ▀▄  ▀▄▄▄▀  ▀▄▄▄▀  █▄▄▄▀  █▄▄▄▄
                               MixCode / HOME

      ╭──────────────────────────────────────────────────────────── New agent ─╮
      │ Ask MixCode to build, fix, or explain...  @ files  / commands          │
      ╰────────────────────────────────────────────────────────────────────────╯
            ~/project   provider/model   High
                               [ Resume ]
```

While Home is unobstructed on a terminal of at least 70×18 cells, a diagonal shimmer sweeps across
the `MIXCODE` logo and sparse stars pulse in the outer blank margins outside the card safe zone.
The animation pauses when leaving Home, opening an overlay or selector, or shrinking the terminal,
and can be toggled via `ui.homeAnimation` in `mixcode_settings.json` or `/settings`
(`MixCode` → `Home launch animation`).

Agents keeps the same top-left badge position with `[ ← Home ]` and ` AGENTS (N) `, and renders a
rounded `Agents` frame filling the viewport (with no bottom composer). The top border carries a
live activity pill (or the compact workdir when quiet), the left pane groups compact single-line
rows across five live states (`Needs you`, `Working`, `Completed`, `Failed`, `Idle`), and the right
pane shows the global `Board` segmented meter, the selected agent's title and status on one row,
the context `Usage` meter, a `model · workdir` line, and the conversation tail under a `Recent` rule:

```text
   [ ← Home ]  AGENTS (3)                                          MixCode v1.8.0
   ╭─ Agents ──────────────────────────────────────────────── 1 working · 1 input ─╮
   │ Agents 3              + New session [ Resume ] │ Board ████████████ 3 total   │
   │ ────────────────────────────────────────────── │ ──────────────────────────── │
   │ ! Needs you (1)                                │ Worker-01 ● Working · 1m 05s │
   │   ! Deploy check                       [input] │ Usage ██░░░░░░░░░░ 21k/200k  │
   │ ● Working (1)                                  │ faux-1 · ~/project           │
   │ ▸ ● Worker-01                      ⠹ [running] │ ─ Recent ─────────────────── │
   │ ✓ Completed (1)                                │ ▎ Run the tests              │
   │   ✓ Research                            [done] │ ↳ bash ×2                    │
   │                                                │ Running tests...             │
   │                                                │                              │
   │ ───────────────────────────────────────────────────────────────────────────── │
   │ ←: Home  ↑/↓: select  →/Enter: attach  Tab: cycle tabs  Ctrl+F: non-idle      │
   ╰───────────────────────────────────────────────────────────────────────────────╯
```

The preview keeps the line breaks of the newest messages. A user message sits on a tinted surface
behind a `▎` bar, consecutive tool calls fold into one line (`↳ read`, `↳ bash ×2`,
`↳ 3 tools · read, edit, bash`), and assistant text gets light Markdown styling: headings, bullets,
quotes, inline code, links shown by their label, and fenced code on a `│` rail. Messages before the
latest user turn are dimmed. When older content does not fit, the `Recent` rule ends in `↑ earlier`.

Each agent occupies one compact row under its state group header (`▸ <glyph> <title>` with its
status chip aligned right). The selected row carries the selection background, and `↑`/`↓` or the
mouse wheel moves through the grouped visual order (wheel clamps at the top and bottom). Clicking an
unselected row selects it to update the preview; clicking the selected row again or double-clicking
any row attaches to that agent, while hovering highlights the row without changing selection. When
the list exceeds the row budget it windows around the selection and marks hidden rows with
`↑ older above` / `↓ newer below`.

The roster lists the whole persisted layout from the first frame. Use **Keep alive** in the detail pane to start a tab and its extensions in the background without switching to it. Other deferred tabs stay idle without a spinner until opened or targeted. Any tab whose runtime is
actively loading (during startup restore or on-demand materialization) shows its spinner and names
its phase: `session` or `resources` (the generic `loading` before a phase is known). A tab parked
on an extension dialog reads `[input]` instead, whichever phase it is on.

When the startup check finds outdated extension packages, Home lists them below `[ Resume ]`
aligned with the composer card (`Package Updates Available`,
`Package updates are available. Run pi update --extensions`, `Packages:`, and one line per
package). On a tight viewport the list clips to `… more package updates · pi update --extensions`
so the centered composer stays in place, and very short viewports hide the notice. Home is the
only surface that shows this notice: Agents, the chat transcript, and pi itself do not carry
release update prompts.

Neither Home nor Agents paints the dock footer: per-agent usage, extension statuses, and extension
widgets stay hidden until an agent is attached (Home draws its own clickable workdir, model, and
thinking bar beneath the centered composer). Everything comes back when an agent is attached.

When the terminal is at least 96 columns wide and the framed interior has at least 12 rows (with
the masthead, frame borders, and tab bar already taken out of the height), the board splits: the
grouped roster on the left, the `Board` meter, metadata, and conversation preview on the right.
Below 96 columns the preview collapses beneath the roster inside the frame, under a rule that
carries the agent's title and model, and takes the rows the roster leaves free; very short or
narrow viewports drop the outer frame and give rows back to the roster.

## Keys

| Key | Action id | Behavior |
| --- | --- | --- |
| `up` / `down` | `app.home.selectPrevious` / `app.home.selectNext` | Agents: move the selection through the visible roster |
| `right` | `app.home.attach` | Empty composer: Home → Agents (when at least one agent exists), Agents → selected agent |
| `enter` | `app.home.send` | Home: launch an agent or run an allowlisted `/command`; Agents: attach to the selected agent |
| `ctrl+f` | `app.home.toggleNonIdle` | Agents: show only agents that are working, failed, finished, or unread |
| `left` | `app.home.returnHome` | Empty composer: agent tab → Agents, Agents → Home |

Every one of these declines the key when it does not apply, so the editor keeps `up`/`down`
(prompt history), `left`/`right` (cursor), `ctrl+f` (cursor right) and `enter` (submit) as
usual on agent tabs (and `left`/`up`/`down` on Home, plus `right` while typing or when no
agents exist). They also decline while the editor's
`@`/`/` completion popup is open, so the popup keeps the keys. `ctrl+j` inserts a newline in the
composer instead of sending.

## Sending from Home

The Home composer is ephemeral: entering Home clears it, and the text never becomes a tab draft.
Agents does not show a bottom composer; pressing `enter` or `right` attaches to the selected tab.

- **On Home**: the empty composer hints `Ask MixCode to build, fix, or explain...  @ files  / commands`
  and frames the card in the pre-launch thinking colour. Clicking the workdir, model, or thinking
  pill (or running `/workdir`, `/model`, `/thinking`, or `app.thinking.cycle`) updates the
  pre-launch config without mutating background tabs; `@` file completion resolves against that
  pre-launch workdir. Pressing `enter` with a prompt spawns a new agent tab with that config and
  attaches to it (reusing a lone untouched startup tab when its workdir matches). Only allowlisted
  built-in slash commands run on Home (`/workdir`, `/model`, `/thinking`, `/scoped-models`,
  `/resume`, `/resume-trash`, `/new-session`, `/batch`, `/jump`, `/tab`, `/save-tabs`,
  `/load-tabs`, `/settings`, `/login`, `/logout`, `/editor`, `/console-history`, `/palette`,
  `/quit`); other slash commands and `!shell` are rejected with a warning toast.

`MPI_DISPLAY_WORKDIR` replaces the workdir shown in the masthead and on each card, and
`MPI_DISPLAY_MODEL` / `MPI_DISPLAY_THINKING` replace the model and thinking labels, so a recording
can hide the real paths and provider. All are unset by default.

## Actions

On Home, `[ Agents (N) ]` switches to Agents and `[ Resume ]` runs `/resume`. On Agents,
`[ ← Home ]` returns to Home, and `+ New session` / `[ Resume ]` run `/new-session` and `/resume`.
Clicks fire on release over the button that was pressed; dragging out cancels, hovering only
repaints, and a resize or a dialog resets the capture.

## Known divergences

Where mixcode-pi's Home page relies on machinery this fork does not have, the fork keeps its own:

- no zen mode; vim mode is a per-tab transcript surface, and Home/Agents neither enter it nor hand
  it on;
- the empty composer's hint names its own surface: Home prompts to start an agent, an agent tab
  reads `Describe your next change...  @ files  / commands`, and vim mode lists its navigation keys
  (Agents renders no bottom composer);
- startup with persisted tabs opens Home while restoring the layout in the background; a cold start
  without persisted tabs, initial messages, or `--continue`/`--resume` also lands on Home;
- an extension's terminal-input handler runs before Home/Agents keys; `@` file completion on Home
  resolves against the pre-launch workdir.
