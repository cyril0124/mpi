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

Agents keeps the same top-left badge position with `[ ← Home ]` and ` AGENTS (N) `, and shows the
roster plus conversation preview above the bottom composer:

```text
   [ ← Home ]  AGENTS (3)                                            MixCode v1.8.0
   ~/project                                                             1 working
   ──────────────────────────────────────────────────────────────────────────────
   Agents 3                                                     + New session  [ Resume ]
   ──────────────────────────────────────────────────────────────────────────────
   › ● Worker-01                                                        ⠹ [running]
     faux-1 · 21k/200k · running 1m 05s
     ⎿ Running the test suite
     ✓ Research                                                        [done]
     grok-4.6 · 8k/500k · 3m ago
     ⎿ Found the parser bug

   ←: Home  ↑/↓: select  →: attach  Enter: send  Tab: cycle tabs  Ctrl+F: non-idle
```

Each card is three rows plus a blank: title with status chip, `model · context · recency`, and
the newest assistant (or system, or user) text. The selected card carries the selection
background. The roster windows around the selection and marks the hidden sides with
`↑ older above` / `↓ newer below`.

While a startup restore is running, the roster lists the whole persisted layout from the first frame.
A tab whose runtime is not built yet keeps its spinner, and its chip names the phase it is in:
`session` or `resources` (the generic `loading` before a phase is known). A tab parked on an
extension dialog reads `[input]` instead, whichever phase it is on.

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

When the table body has at least 114 columns and 18 rows to work with (roughly a 120-column
terminal, with the masthead and tab bar already taken out of the height) the page splits: roster
on the left, the selected agent's conversation on the right. Below that the conversation
collapses into a short preview panel under the roster, and very short viewports give every row
to the roster.

## Keys

| Key | Action id | Behavior |
| --- | --- | --- |
| `up` / `down` | `app.home.selectPrevious` / `app.home.selectNext` | Agents: move the selection through the visible roster |
| `right` | `app.home.attach` | Agents: attach to the selected agent (requires an empty composer; declined on Home) |
| `enter` | `app.home.send` | Home: launch an agent or run an allowlisted `/command`; Agents: send to the selected agent while staying on Agents |
| `ctrl+f` | `app.home.toggleNonIdle` | Agents: show only agents that are working, failed, finished, or unread |
| `left` | `app.home.returnHome` | Empty composer: agent tab → Agents, Agents → Home |

Every one of these declines the key when it does not apply, so the editor keeps `up`/`down`
(prompt history), `left`/`right` (cursor), `ctrl+f` (cursor right) and `enter` (submit) as
usual on agent tabs (and `left`/`right`/`up`/`down` on Home). They also decline while the editor's
`@`/`/` completion popup is open, so the popup keeps the keys. `ctrl+j` inserts a newline in the
composer instead of sending.

## Sending from Home

The composer is ephemeral on both views: entering Home or Agents clears it, and the text never
becomes a tab draft.

- **On Home**: the empty composer hints `Ask MixCode to build, fix, or explain...  @ files  / commands`
  and frames the card in the pre-launch thinking colour. Clicking the workdir, model, or thinking
  pill (or running `/workdir`, `/model`, `/thinking`, or `app.thinking.cycle`) updates the
  pre-launch config without mutating background tabs; `@` file completion resolves against that
  pre-launch workdir. Pressing `enter` with a prompt spawns a new agent tab with that config and
  attaches to it (reusing a lone untouched startup tab when its workdir matches). Only allowlisted
  built-in slash commands run on Home (`/workdir`, `/model`, `/thinking`, `/scoped-models`,
  `/resume`, `/resume-trash`, `/new-session`, `/batch`, `/jump`, `/tab`, `/settings`, `/login`,
  `/logout`, `/editor`, `/console-history`, `/palette`, `/quit`); other slash commands and `!shell`
  are rejected with a warning toast.
- **On Agents**: the empty composer names the agent the next message goes to
  (`Send to <agent>...  @ files  / commands`, or `Select an agent...` with an empty roster) and uses
  the neutral thinking colour. `enter` with plain text submits to the selected tab's session while
  Agents stays focused (steering if already working); `/command` and `!shell` attach to the selected
  tab first and run through the normal dispatcher. Sending does not clear the target tab's unread
  badge; only attaching does.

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
- the empty composer's hint names its own surface: Home prompts to start an agent, Agents names the
  target agent, an agent tab reads `Describe your next change...  @ files  / commands`, and vim
  mode lists its navigation keys;
- startup with persisted tabs opens Home while restoring the layout in the background; a cold start
  without persisted tabs, initial messages, or `--continue`/`--resume` also lands on Home;
- an extension's terminal-input handler runs before Home/Agents keys; `@` file completion resolves
  against the pre-launch workdir on Home and against the bound tab's workdir on Agents.
