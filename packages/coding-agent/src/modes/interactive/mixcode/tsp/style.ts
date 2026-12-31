/**
 * Lightweight stylesheet injected via `tsp;s` for MixCode-specific surface roles.
 * Complements Tern's built-in `omp-composer.css` / `omp-chat-reader.css` / `omp-panels.css`
 * using native theme tokens (`--bg-*`, `--t*`, `--l*`, `--fill-*`, `--sans`, `--mono`).
 */

export const MPI_TSP_STYLESHEET_NAME = "mpi-main";
export const MPI_DRAWER_STYLESHEET_NAME = "mpi-drawer";
export const MPI_DRAFT_STYLESHEET_NAME = "mpi-draft";
export const MPI_MOBILE_STYLESHEET_NAME = "mpi-mobile";
export const MPI_VIM_PIN_STYLESHEET_NAME = "mpi-vim-pin";
export const MPI_CLICK_STYLESHEET_NAME = "mpi-click";

export const MPI_CLICK_STYLESHEET = compactTspCss(`
[data-role="mpi.prompt.preview"] {
	max-height: calc(4 * var(--sf-lh, 1.55em));
	overflow: clip;
	mask-image: linear-gradient(#000 70%, transparent);
}
.sf-button[data-role="mpi.prompt.toggle"] {
	display: flex;
	align-self: center;
	width: fit-content;
	margin: 0 auto;
	border-radius: 999px;
	padding: 6px 15px;
	background: var(--bg-3);
	color: var(--t1);
	box-shadow: 0 2px 6px #0002;
}
[data-role="mpi.prompt.preview"] + [data-role="mpi.prompt.toggle"] { margin-top: -0.6lh; position: relative; }
@media (max-width: 600px) {
	.sf-button[data-role="mpi.prompt.toggle"] { min-height: 40px; }
}
.sf-button[data-role="mpi.prompt.toggle"]:hover { background: var(--bg-4); }
[data-role="mpi.prompt.toggle"]::after {
	content: "";
	width: 6px;
	height: 6px;
	border: solid currentColor;
	border-width: 0 1.5px 1.5px 0;
	transform: translateY(2px) rotate(225deg);
}
[data-role="mpi.prompt.preview"] + [data-role="mpi.prompt.toggle"]::after { transform: translateY(-1px) rotate(45deg); }
[data-mark^="arguments-"] > .sf-tool-head .sf-tool-acts { display: inline-flex !important; opacity: 1; pointer-events: auto; }
[data-mark^="arguments-"].sf-work-open { position: relative; }
[data-mark^="arguments-"].sf-work-open > .sf-tool-head { display: flex !important; position: absolute; top: -25px; right: 0; z-index: 2; padding: 0 !important; margin: 0 !important; min-height: 24px !important; height: 24px; }
[data-mark^="arguments-"].sf-work-open > .sf-tool-head > :not(.sf-tool-acts) { display: none; }
.sf-work-line:has(+ [data-mark^="arguments-"].sf-work-open) { padding-right: 48px; }
[data-mark^="arguments-"] > .sf-tool-head .sf-tool-act { display: inline-flex !important; align-items: center; font-family: var(--mono); color: var(--t3); min-height: 24px; }
[data-mark="arguments-open"] > .sf-tool-head .sf-tool-act { color: var(--accent); background: var(--fill-2); }
:is([data-role="mpi.component.click"], [data-role="mpi.widget.line"], [data-role="mpi.widget.rows.line"], [data-role="mpi.widget.ansi.line"]).sf-act { cursor: pointer; }
[data-role="mpi.component.rows"] > .sf-rows { width: 100%; min-width: 0; }
[data-role="mpi.component.click"].sf-act { border-radius: var(--r-chip); }
[data-role="mpi.component.click"][data-mark="single"].sf-act { background: var(--fill-1); padding: 4px 0; margin: 3px 0; }
@media (max-width: 600px) {
 [data-role="mpi.component.click"][data-mark="single"].sf-act { padding: 10px 0; }
}
[data-role="mpi.component.click"].sf-act:hover { background: var(--fill-2); }
[data-role="mpi.component.click"].sf-act:active { background: var(--fill-3); }
`);

/**
 * Minimal dynamic `s` stylesheet installed while Vim scrolls inside a tall work-fold gap
 * (e.g. `.sf-work-shots` galleries). Uses a negative `top` offset on `mpi.vim.pin` inside the
 * following block (or a zero-height trailing anchor) so Tern scrolls smoothly into the gallery
 * without ever revealing or unfolding a folded tool step.
 */
export function buildVimGapPinStylesheet(offsetPx: number, mark: string): string {
	const px = Math.max(1, Math.round(offsetPx));
	return `[data-role='omp.error']{position:relative}[data-role='mpi.vim.gap-anchor']{position:relative;height:0;margin:0!important;padding:0!important;border:0!important;overflow:visible!important;pointer-events:none}[data-role='mpi.vim.pin'][data-mark='${mark}']{top:-${px}px}`;
}

const VIM_SCROLL_PIN_PERCENT_RULES = Array.from(
	{ length: 99 },
	(_, index) => `[data-role="mpi.vim.pin"][data-mark="p${index + 1}"]{top:${index + 1}%}`,
).join("\n");

/**
 * Dynamic `s` stylesheet installed while the wide-screen right Widgets split drawer is open.
 * Uses direct role/class selectors (not a `main[0]` sibling sentinel) so Tern transcript
 * virtualization (`.sf-cold-chunk`) can never drop left-pane reflow on long conversations.
 */
export function buildDrawerInsetStylesheet(widthPct: number): string {
	const pct = Math.max(20, Math.min(65, Math.round(widthPct)));
	const w = `${pct}%`;
	return compactTspCss(`
:is(
	.sf-work,
	.sf-work-head,
	.sf-work-line,
	.sf-work-shots,
	.sf-work-more,
	.sf-work-stats,
	.sf-work-spots,
	.sf-work-omitted,
	.sf-thought-sum,
	.sf-cold-chunk,
	.sf-tool,
	.sf-section[data-role^="omp.thinking"],
	[data-role="omp.welcome"],
	[data-role="omp.user"],
	[data-role="omp.assistant"],
	[data-role="omp.error"],
	[data-role="omp.jobs.run"],
	[data-role="mpi.custom-entry"],
	[data-role="mpi.custom-message"],
	.sf-card[data-chat-part="note"],
	[data-role^="omp.notice."],
	[data-role="omp.status-block"]
) {
	margin-left: 0 !important;
	margin-right: ${w} !important;
	width: calc(100% - ${w} - 32px) !important;
	max-width: min(var(--rd-measure, 880px), calc(100% - ${w} - 32px)) !important;
	box-sizing: border-box;
}
:is(.sf-work, [data-role="omp.assistant"], [data-role="omp.user"]) :is(
	.sf-tool,
	.sf-section[data-role^="omp.thinking"],
	.sf-card[data-chat-part="note"],
	[data-role="omp.jobs.run"],
	[data-role="mpi.custom-entry"],
	[data-role="mpi.custom-message"]
) {
	margin-right: 0 !important;
	width: auto !important;
	max-width: 100% !important;
}
:is(
	[data-id="mpi.composer"],
	[data-role="omp.hud.activity"],
	[data-role="omp.queue"],
	[data-role="mpi.dock.widgets"],
	[data-role="mpi.context.details"],
	[data-role="mpi.vim.bar"],
	[data-role="omp.status"]
) {
	align-self: center !important;
	margin-left: 0 !important;
	margin-right: ${w} !important;
	width: calc(100% - ${w} - 32px) !important;
	max-width: min(var(--rd-composer, 736px), calc(100% - ${w} - 32px)) !important;
	box-sizing: border-box;
}
`);
}

const TAB_COLOR_CSS_TOKENS = [
	["red", "var(--bad)"],
	["green", "var(--ok)"],
	["yellow", "var(--warn)"],
	["blue", "var(--accent)"],
	["magenta", "var(--live)"],
	["cyan", "light-dark(#0e7490, #38bdf8)"],
	["white", "light-dark(#64748b, #e2e8f0)"],
	["gray", "light-dark(#71717a, #94a3b8)"],
] as const;

const TAB_COLOR_VAR_RULES = TAB_COLOR_CSS_TOKENS.map(
	([name, value]) =>
		`[data-mark="tab-color-${name}"], [data-id="mpi.picker.tabs"] .pk-row:has(.pk-badge[title="Tab color: ${name}"]) { --mpi-tab-c: ${value}; }`,
).join("\n");

function compactTspCss(css: string): string {
	// Keep CSS single-frame under Tern's 64 KiB APC limit by removing indentation/comments
	// and switching attribute quotes to single quotes (avoiding `\"` JSON escaping bloat).
	const normalized = css
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/"([^"\\]*)"/g, (_, inner: string) => (inner.includes("'") ? `"${inner}"` : `'${inner}'`));
	let out = "";
	for (const rawLine of normalized.split("\n")) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		if (out.length === 0) {
			out = line;
			continue;
		}
		const prev = out[out.length - 1]!;
		const next = line[0]!;
		const noSpace =
			prev === "{" ||
			prev === "}" ||
			prev === ";" ||
			prev === "," ||
			prev === "(" ||
			prev === ":" ||
			next === "}" ||
			next === ")";
		out += noSpace ? line : ` ${line}`;
	}
	return out;
}

export const MPI_TSP_STYLESHEET = compactTspCss(`
[data-role^="omp.editor"] .sf-deco.sf-caption {
	display: none !important;
}
[data-role="mpi.tabbar.wrap"] {
	position: absolute;
	top: 0;
	left: 0;
	right: 0;
	padding: var(--tv-py, 6px) 14px 6px;
	justify-content: flex-start;
	pointer-events: none;
	background: var(--tv-bg, var(--bg-4));
	box-shadow: inset 0 -1px var(--l1);
}
[data-role="mpi.tabbar.wrap"][data-mark="screen"] {
	padding: 0 max(0px, calc(14px - var(--tv-px, 10px))) 6px;
	background: transparent;
}
.sf-spacer.sz-md[data-role="mpi.tabbar.clearance"] {
	flex: none;
	--mpi-clr-rd: calc(32px + var(--tv-py, 6px) - var(--rd-gap) - 18px);
	--mpi-clr-sp: calc(32px + var(--tv-py, 6px) - var(--sp-gap) - 14px);
	--mpi-clr-cn: calc(32px + var(--tv-py, 6px) - var(--cn-gap) + 6px);
	height: var(--mpi-clr-rd, var(--mpi-clr-sp, var(--mpi-clr-cn, 42px)));
	pointer-events: none;
}
.sf-spacer.sz-md[data-role="mpi.tabbar.clearance"][data-mark="rows-2"] {
	--mpi-clr-rd: calc(62px + var(--tv-py, 6px) - var(--rd-gap) - 18px);
	--mpi-clr-sp: calc(62px + var(--tv-py, 6px) - var(--sp-gap) - 14px);
	--mpi-clr-cn: calc(62px + var(--tv-py, 6px) - var(--cn-gap) + 6px);
	height: var(--mpi-clr-rd, var(--mpi-clr-sp, var(--mpi-clr-cn, 72px)));
}
.sf-spacer.sz-md[data-role="mpi.tabbar.clearance"][data-mark="rows-3"] {
	--mpi-clr-rd: calc(92px + var(--tv-py, 6px) - var(--rd-gap) - 18px);
	--mpi-clr-sp: calc(92px + var(--tv-py, 6px) - var(--sp-gap) - 14px);
	--mpi-clr-cn: calc(92px + var(--tv-py, 6px) - var(--cn-gap) + 6px);
	height: var(--mpi-clr-rd, var(--mpi-clr-sp, var(--mpi-clr-cn, 102px)));
}
.sf-spacer.sz-md[data-role="mpi.tabbar.clearance"][data-mark="rows-4"] {
	--mpi-clr-rd: calc(122px + var(--tv-py, 6px) - var(--rd-gap) - 18px);
	--mpi-clr-sp: calc(122px + var(--tv-py, 6px) - var(--sp-gap) - 14px);
	--mpi-clr-cn: calc(122px + var(--tv-py, 6px) - var(--cn-gap) + 6px);
	height: var(--mpi-clr-rd, var(--mpi-clr-sp, var(--mpi-clr-cn, 132px)));
}
.sf-spacer.sz-md[data-role="mpi.tabbar.clearance"][data-mark="rows-5"] {
	--mpi-clr-rd: calc(152px + var(--tv-py, 6px) - var(--rd-gap) - 18px);
	--mpi-clr-sp: calc(152px + var(--tv-py, 6px) - var(--sp-gap) - 14px);
	--mpi-clr-cn: calc(152px + var(--tv-py, 6px) - var(--cn-gap) + 6px);
	height: var(--mpi-clr-rd, var(--mpi-clr-sp, var(--mpi-clr-cn, 162px)));
}
.sf-spacer.sz-xs[data-role="mpi.tail.sentinel"] {
	flex: none;
	height: 0;
	margin-top: calc(0px - var(--rd-gap, var(--sp-gap, var(--cn-gap, var(--sf-block-gap, 16px)))));
	pointer-events: none;
}
[data-role="mpi.tabbar"] {
	pointer-events: auto;
	width: 100%;
	max-width: 100%;
	min-width: 0;
	align-items: center;
	gap: 4px !important;
}
[data-role="mpi.tabbar"]:has(> [data-role="mpi.tabbar.rows"]) {
	align-items: stretch;
	gap: 8px !important;
}
[data-role="mpi.tabbar.rail"] {
	flex: none;
	align-self: stretch;
	justify-content: flex-start;
}
[data-role="mpi.tabbar.rail"]:not(:last-child) {
	padding-right: 8px;
	box-shadow: inset -1px 0 0 var(--l1);
}
[data-role="mpi.tabbar.rows"] {
	flex: 1 1 auto;
	min-width: 0;
	max-width: 100%;
	align-items: flex-start;
	gap: 4px !important;
}
[data-role="mpi.tabbar.row"] {
	pointer-events: auto;
	max-width: 100%;
	min-width: 0;
	align-items: center;
	gap: 4px !important;
	overflow-x: auto;
	scrollbar-width: none;
}
[data-role="mpi.tabbar"]:not(:has(> [data-role="mpi.tabbar.rows"])) {
	overflow-x: auto;
	scrollbar-width: none;
}
[data-role="mpi.tab"],
[data-role="mpi.tab.recent"],
[data-role="mpi.tab.home"],
[data-role="mpi.tab.active"],
[data-role="mpi.tab.more"] {
	position: relative;
	flex: none;
	align-items: center;
	gap: 6px !important;
	height: 26px;
	padding: 0 8px;
	border-radius: 7px;
	background: transparent;
	font: 430 12.5px/1.2 var(--sans);
	letter-spacing: -0.005em;
	color: var(--t3);
	white-space: nowrap;
	cursor: pointer;
	user-select: none;
	-webkit-user-select: none;
}
[data-role="mpi.tabbar"] > [data-id="mpi.tabs.home"]:not(:last-child),
[data-role="mpi.tabbar.row"] > [data-id="mpi.tabs.home"]:not(:last-child) {
	margin-right: 10px;
}
[data-role="mpi.tabbar"] > [data-id="mpi.tabs.home"]:not(:last-child)::after,
[data-role="mpi.tabbar.row"] > [data-id="mpi.tabs.home"]:not(:last-child)::after {
	content: "";
	position: absolute;
	right: -7px;
	top: 5px;
	width: 1px;
	height: 16px;
	background: var(--l1);
	pointer-events: none;
}
[data-id="mpi.tabs.home"][data-mark="icon-only"] {
	width: 26px;
	padding: 0 !important;
	justify-content: center;
}
[data-role="mpi.tab.recent"],
[data-role="mpi.tab.home"] {
	font-weight: 500;
	color: var(--t2);
}
[data-role="mpi.tab.more"] {
	gap: 5px !important;
	padding: 0 8px;
	font: 550 11.5px/1 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t2);
	background: var(--fill-1);
}
:is([data-role="mpi.tab"], [data-role="mpi.tab.recent"], [data-role="mpi.tab.home"], [data-role="mpi.tab.more"]):hover {
	color: var(--t1);
	background: var(--fill-2);
}
[data-role="mpi.tab.active"] {
	padding: 0 10px;
	font-weight: 560;
	color: var(--t1);
	max-width: 100%;
	min-width: 0;
	flex: 0 1 auto;
	background: var(--sel-bg, light-dark(#ffffff, var(--fill-3)));
	box-shadow:
		inset 0 0 0 1px light-dark(var(--l2), var(--l1)),
		0 1px 2px light-dark(rgb(0 0 0 / 7%), rgb(0 0 0 / 28%));
}
[data-role="mpi.tabbar"] [data-role^="mpi.tab.title"],
[data-role="mpi.tab.more.text"] {
	flex: none;
	color: inherit;
	white-space: nowrap;
}
[data-role="mpi.tab.title.done"] {
	font-weight: 560;
	color: var(--t1);
}
[data-role="mpi.tab.title.bold"] {
	font-weight: 580;
}
[data-role="mpi.tab.active"] > [data-role^="mpi.tab.title"] {
	flex: 0 1 auto;
	min-width: 0;
	overflow-x: auto;
	scrollbar-width: none;
}
[data-role="mpi.tabbar"][data-mark~="clipped"] [data-role="mpi.tab.active"] > [data-role^="mpi.tab.title"] {
	mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 22px), transparent 100%);
}
${TAB_COLOR_VAR_RULES}
[data-role="mpi.tab"][data-mark^="tab-color-"],
[data-role="mpi.tab.recent"][data-mark^="tab-color-"] {
	background: rgb(from var(--mpi-tab-c) r g b / 11%);
	box-shadow: inset 0 0 0 1px rgb(from var(--mpi-tab-c) r g b / 16%);
	color: var(--t2);
}
[data-role="mpi.tab"][data-mark^="tab-color-"]:hover,
[data-role="mpi.tab.recent"][data-mark^="tab-color-"]:hover {
	background: rgb(from var(--mpi-tab-c) r g b / 17%);
	color: var(--t1);
}
[data-role="mpi.tab.active"][data-mark^="tab-color-"] {
	background: rgb(from var(--mpi-tab-c) r g b / 18%);
	box-shadow: inset 0 0 0 1px rgb(from var(--mpi-tab-c) r g b / 30%);
}
[data-role="mpi.tabbar"] :is(.sf-spinner, [data-role="mpi.tab.status"], [data-role="mpi.tab.status"] .ico) {
	flex: none;
	width: 13px;
	height: 13px;
}
[data-role="mpi.tab.status"][data-tone="error"] { color: var(--bad-ink, var(--bad)); }
[data-role="mpi.tab.status"][data-tone="warning"] { color: var(--warn-ink, var(--warn)); }
[data-role="mpi.tab.status"][data-tone="success"] { color: var(--ok-ink, var(--ok)); }
[data-role="mpi.tab.status"][data-tone="pending"] { color: var(--live-ink, var(--live)); }
[data-role="mpi.tab.status"][data-tone="muted"] { color: var(--t3); }
[data-role="mpi.tab.home-icon"], [data-role="mpi.tab.home-icon"] .ico {
	flex: none;
	width: 12px;
	height: 12px;
}
[data-role="mpi.tab.preview"] {
	max-width: min(340px, 80vw);
	gap: 5px !important;
	font: 12px/1.4 var(--sans);
	color: var(--t2);
	overflow-wrap: anywhere;
}
[data-role="mpi.tab.preview"] > .sf-text:first-child {
	font-weight: 600;
	font-size: 13px;
	color: var(--t1);
}
.sf-col[data-role="omp.queue"] {
	position: relative;
	padding-bottom: 5px;
	margin-bottom: 2px;
	border-bottom: 1px solid var(--l2);
}
[data-role="omp.queue"]::after {
	content: "";
	position: absolute;
	bottom: -1px;
	left: 0;
	width: 36px;
	height: 1px;
	background: var(--accent);
}
[data-role="mpi.queue.header"],
[data-role="mpi.queue.toggle"],
[data-role="omp.queue.edit"],
[data-role="mpi.working.hint"] {
	align-items: center;
	gap: 6px !important;
	min-height: 22px;
	font: 500 12px/1 var(--sans);
	color: var(--t2);
}
[data-role="mpi.queue.toggle"],
[data-role="omp.queue.edit"],
[data-role="mpi.working.hint"] {
	flex: none;
	cursor: pointer;
	user-select: none;
	-webkit-user-select: none;
	padding: 0 6px;
	border-radius: 5px;
}
[data-role="mpi.queue.toggle"] > .sf-text:first-child {
	font-weight: 600;
	color: var(--t1);
}
[data-role="mpi.queue.more"],
[data-role="mpi.queue.count"] {
	font-weight: 400;
	color: var(--t3);
}
[data-role="mpi.queue.paused"] {
	padding-left: 9px;
	border-left: 1px solid var(--l2);
	color: var(--t2);
}
[data-role="omp.queue.edit"],
[data-role="mpi.working.hint"] {
	margin-left: auto;
}
[data-role="mpi.queue.toggle"]:hover,
[data-role="omp.queue.edit"]:hover,
[data-role="mpi.working.hint"]:hover {
	color: var(--t1);
	background: var(--fill-2);
}
[data-role="mpi.working.hint"] .kbd {
	font: 550 11px/18px var(--sans);
	padding: 0 5px;
	color: var(--t2);
	background: var(--fill-2);
	box-shadow: inset 0 0 0 1px var(--l2);
}
[data-role="omp.queue"] > [data-role="omp.queue.item"] {
	box-sizing: border-box;
	width: 100%;
	align-items: center;
	min-width: 0;
	min-height: 25px;
	padding: 0 6px;
	gap: 8px !important;
	background: transparent;
}
[data-role="omp.queue.item"] > [data-role="mpi.queue.kind"] {
	flex: none !important;
	width: 62px;
	font: 550 12px/1 var(--sans);
	color: var(--t2);
}
[data-role="mpi.queue.preview"],
[data-role="omp.hud.activity"] [data-role="omp.working.label"] {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
[data-role="mpi.queue.preview"] {
	flex: 1 1 0;
	color: var(--t3);
}
[data-role="mpi.dock.widgets"], [data-role="mpi.context.details"] {
	flex: none;
	box-sizing: border-box;
	align-self: flex-start;
	--mpi-w-sp: calc(100% - 2 * var(--sp-side));
	--mpi-w-cn: calc(min(100%, 1040px) - var(--cn-gut) + 12px);
	width: var(--mpi-w-sp, var(--mpi-w-cn, min(var(--rd-composer, 736px), calc(100% - 28px))));
	max-width: var(--mpi-w-sp, var(--mpi-w-cn, min(var(--rd-composer, 736px), calc(100% - 28px))));
	--mpi-m-sp: 0 var(--sp-side) 8px;
	--mpi-m-cn: 0 0 8px calc(max(0px, (100% - 1040px) / 2) + var(--cn-gut) - 12px);
	margin: var(--mpi-m-sp, var(--mpi-m-cn, 0 auto 8px));
	border-top: 1px solid var(--l1);
}
[data-role="mpi.dock.widgets"] > .sf-rows { width: 100%; min-width: 0; }
[data-role="mpi.widget.strip-wrap"] {
	min-height: 32px;
	padding: 5px 0;
	align-items: center;
	border-bottom: 1px solid var(--l1);
}
[data-role="mpi.widget.strip-wrap"] > .sf-status[data-role="mpi.widget.strip"],
[data-role="mpi.widget.strip.fallback"] {
	flex: 1 1 0;
	min-width: 0;
	height: auto;
	min-height: 22px;
	padding: 0;
	background: transparent;
	border: 0;
	box-shadow: none;
	overflow: hidden;
	font: 400 11.5px/1.3 var(--sans);
	color: var(--t2);
}
[data-role="mpi.widget.strip-wrap"] > .sf-status[data-role="mpi.widget.strip"] > .sf-st-row { padding: 0; gap: 6px; }
[data-role="mpi.widget.strip-wrap"] > .sf-status[data-role="mpi.widget.strip"] .sf-st-l { gap: 6px; }
.sf-seg[data-role="mpi.widget.seg"],
.sf-text[data-role="mpi.widget.seg"] {
	position: relative;
	height: 22px;
	padding: 0 8px 0 18px !important;
	border-radius: var(--r-chip, 6px);
	font: 400 11.5px/1.3 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t2);
	background: transparent;
	transition: background-color 0.12s var(--ease), color 0.12s var(--ease);
}
.sf-seg[data-role="mpi.widget.seg"]::before,
.sf-text[data-role="mpi.widget.seg"]::before {
	content: ""; position: absolute; left: 7px; top: 50%; transform: translateY(-50%); width: 5px; height: 5px; border-radius: 50%; background: var(--t4);
}
.sf-seg[data-role="mpi.widget.seg"][data-mark="live"]::before,
.sf-text[data-role="mpi.widget.seg"][data-mark="live"]::before { background: var(--accent); }
.sf-seg[data-role="mpi.widget.seg"][data-mark="error"]::before,
.sf-text[data-role="mpi.widget.seg"][data-mark="error"]::before { background: var(--bad); }
.sf-seg[data-role="mpi.widget.seg"][data-mark="warning"]::before,
.sf-text[data-role="mpi.widget.seg"][data-mark="warning"]::before { background: var(--warn); }
.sf-seg[data-role="mpi.widget.seg"][data-mark="success"]::before,
.sf-text[data-role="mpi.widget.seg"][data-mark="success"]::before { background: var(--ok); }
.sf-seg[data-role="mpi.widget.seg"][data-mark="error"],
.sf-text[data-role="mpi.widget.seg"][data-mark="error"] { background: var(--bad-tint); color: var(--bad-ink, var(--t1)); }
.sf-seg[data-role="mpi.widget.seg"]:hover,
.sf-text[data-role="mpi.widget.seg"]:hover { background: var(--fill-2); color: var(--t1); transition-duration: 0s; }
.sf-seg[data-role="mpi.widget.seg"][data-mark="error"]:hover { background: var(--bad-tint-strong, var(--fill-3)); }
[data-role="mpi.widget.strip-drawer"] {
	flex: none;
	height: 22px;
	padding: 0 8px 0 10px;
	margin-left: 6px;
	border-left: 1px solid var(--l1);
	border-radius: var(--r-chip, 6px);
	font: 500 11px/1 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t3);
}
[data-role="mpi.widget.strip-drawer"]:hover { background: var(--fill-2); color: var(--t1); }
[data-role="mpi.widget.headless"] {
	position: relative;
	min-height: 30px;
	padding: 4px 4px 4px 18px;
	border-bottom: 1px solid var(--l1);
	align-items: center;
}
[data-role="mpi.widget.headless"]::before {
	content: ""; position: absolute; left: 7px; top: 50%; transform: translateY(-50%); width: 5px; height: 5px; border-radius: 50%; background: var(--t4);
}
[data-role="mpi.widget.headless"][data-mark="live"]::before { background: var(--accent); }
[data-role="mpi.widget.headless"][data-mark="error"]::before { background: var(--bad); }
[data-role="mpi.widget.headless"][data-mark="warning"]::before { background: var(--warn); }
[data-role="mpi.widget.headless"][data-mark="success"]::before { background: var(--ok); }
[data-role="mpi.widget.headless.body"] { flex: 1 1 0; min-width: 0; overflow: hidden; }
[data-role="mpi.widget.headless.fold"] {
	flex: none; width: 18px; height: 18px; border-radius: var(--r-chip, 6px); color: var(--t3); opacity: 0.45;
	transition: opacity 0.12s var(--ease), background-color 0.12s var(--ease);
}
[data-role="mpi.widget.headless"]:hover [data-role="mpi.widget.headless.fold"] { opacity: 1; color: var(--t1); }
[data-role="mpi.widget.headless.fold"]:hover { background: var(--fill-2); }
[data-role="mpi.widget.section"] { padding: 4px 0; border-bottom: 1px solid var(--l1); background: transparent; }
.sf-section[data-role="mpi.widget.section"] > .sf-section-head { min-height: 26px; padding: 3px 6px; border-radius: var(--r-chip, 6px); gap: 6px; }
.sf-section[data-role="mpi.widget.section"] > .sf-section-head:hover { background: var(--fill-1); }
.sf-section[data-role="mpi.widget.section"] > .sf-section-body { padding: 4px 0 6px 20px; gap: 3px; box-shadow: inset 1px 0 0 var(--l2); }
[data-role="mpi.widget.section.head"] { flex: 1 1 0; min-width: 0; align-items: center; }
[data-role="mpi.widget.section.title"] { position: relative; padding-left: 11px; font: 500 11.5px/1.3 var(--sans); color: var(--t2); white-space: nowrap; }
.sf-section[data-role="mpi.widget.section"]:not(.collapsed) [data-role="mpi.widget.section.title"] { color: var(--t1); }
[data-role="mpi.widget.section.title"]::before {
	content: ""; position: absolute; left: 0; top: 50%; transform: translateY(-50%); width: 5px; height: 5px; border-radius: 50%; background: var(--t4);
}
[data-role="mpi.widget.section.title"][data-mark="live"]::before { background: var(--accent); }
[data-role="mpi.widget.section.title"][data-mark="error"]::before { background: var(--bad); }
[data-role="mpi.widget.section.title"][data-mark="warning"]::before { background: var(--warn); }
[data-role="mpi.widget.section.title"][data-mark="success"]::before { background: var(--ok); }
[data-role="mpi.widget.section.meta"] { flex: 1 1 0; min-width: 0; font: 400 11.5px/1.3 var(--sans); font-variant-numeric: tabular-nums; color: var(--t3); }
[data-role="mpi.widget.hover"] { max-width: min(360px, 75vw); padding: 2px 1px; }
[data-role="mpi.widget.hover.title"] { font: 600 12px/1.3 var(--sans); color: var(--t1); }
[data-role="mpi.widget.hover.status"] { font: 500 11px/1.25 var(--sans); }
[data-role="mpi.widget.hover.body"] { font: 400 11.5px/1.4 var(--sans); font-variant-numeric: tabular-nums; color: var(--t2); }
[data-role="mpi.widget.hover.hint"] { font: 400 10.5px/1.3 var(--sans); color: var(--t3); }
.sf-card[data-role="mpi.widget.card"] { border-radius: 0; background: transparent; border-bottom: 1px solid var(--l1); }
.sf-card[data-role="mpi.widget.card"] > .sf-card-head { min-height: 30px; padding: 5px 14px; gap: 8px; }
.sf-card[data-role="mpi.widget.card"] > .sf-card-head > .sf-head { position: relative; padding-left: 11px; font: 500 12px/1.25 var(--sans); color: var(--t1); white-space: nowrap; }
.sf-card[data-role="mpi.widget.card"] > .sf-card-head > .sf-head::before {
	content: ""; position: absolute; left: 0; top: 50%; transform: translateY(-50%); width: 5px; height: 5px; border-radius: 50%; background: var(--t4);
}
.sf-card[data-role="mpi.widget.card"][data-mark="live"] > .sf-card-head > .sf-head::before { background: var(--accent); }
.sf-card[data-role="mpi.widget.card"][data-mark="error"] > .sf-card-head > .sf-head::before { background: var(--bad); }
.sf-card[data-role="mpi.widget.card"][data-mark="warning"] > .sf-card-head > .sf-head::before { background: var(--warn); }
.sf-card[data-role="mpi.widget.card"][data-mark="success"] > .sf-card-head > .sf-head::before { background: var(--ok); }
.sf-card[data-role="mpi.widget.card"] > .sf-card-head > .sf-card-meta { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 400 11.5px/1.25 var(--sans); font-variant-numeric: tabular-nums; color: var(--t3); }
.sf-card[data-role="mpi.widget.card"] > .sf-card-body { padding: 2px 14px 10px; gap: 3px; box-shadow: none; }
[data-role="mpi.widget.more"] { align-self: flex-start; margin-top: 3px; padding: 2px 7px; border-radius: var(--r-chip, 6px); font: 500 11px/1.3 var(--sans); color: var(--t3); cursor: pointer; }
[data-role="mpi.widget.more"]:hover { background: var(--fill-2); color: var(--t1); }
[data-role="mpi.widget.line"] { min-width: 0; font: 400 12px/1.45 var(--sans); font-variant-numeric: tabular-nums; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--t2); }
[data-role="mpi.widget.line"] .sf-t-code { font-size: 11px; padding: 0 4px; border-radius: 4px; background: var(--fill-2); box-shadow: none; overflow-wrap: anywhere; }
[data-role="mpi.widget.line"][data-mark="indent-1"] { padding-left: 10px; }
[data-role="mpi.widget.line"][data-mark="indent-2"] { padding-left: 22px; }
[data-role="mpi.widget.line"][data-mark="indent-3"] { padding-left: 34px; }
[data-role="mpi.widget.line"][data-mark="indent-4"] { padding-left: 46px; }
[data-role="mpi.widget.line"].sf-act { align-self: stretch; box-sizing: border-box; padding: 1px 6px; border-radius: 5px; transition: background-color 0.12s var(--ease); }
[data-role="mpi.widget.line"].sf-act[data-mark="indent-1"] { padding-left: 16px; }
[data-role="mpi.widget.line"].sf-act[data-mark="indent-2"] { padding-left: 28px; }
[data-role="mpi.widget.line"].sf-act[data-mark="indent-3"] { padding-left: 40px; }
[data-role="mpi.widget.line"].sf-act[data-mark="indent-4"] { padding-left: 52px; }
:is([data-role="mpi.widget.line"].sf-act, [data-role="mpi.widget.ansi.line"], [data-role="mpi.widget.rows-scroll"] > [data-role="mpi.widget.rows.line"]):hover { background: var(--fill-2); transition-duration: 0s; }
:is([data-role="mpi.widget.line"].sf-act, [data-role="mpi.widget.ansi.line"], [data-role="mpi.widget.rows-scroll"] > [data-role="mpi.widget.rows.line"]):active { background: var(--fill-3); }
[data-role="mpi.widget.line"] .sf-t-del { color: var(--t4); }
[data-role="mpi.widget.body.clamped"], [data-role="mpi.widget.scroll"] > .sf-scroll-view { gap: 3px; }
[data-role="mpi.widget.ansi"] { font-size: 11.5px; line-height: 1.45; }
[data-role="mpi.widget.ansi-list"] { width: 100%; min-width: 0; }
[data-role="mpi.widget.ansi.line"] { align-self: stretch; box-sizing: border-box; font-size: 11.5px; line-height: 1.45; padding: 1px 4px; border-radius: 4px; transition: background-color 0.12s var(--ease); }
[data-role="mpi.widget.rows-scroll"] { min-width: 0; width: 100%; overflow-x: auto; overflow-y: hidden; scrollbar-width: thin; background: transparent; box-shadow: none; padding: 2px 0; box-sizing: border-box; }
[data-role="mpi.widget.rows-scroll"] > .sf-rows { width: max-content; min-width: 100%; font-size: 11.5px; line-height: 1.45; }
[data-role="mpi.widget.rows-scroll"] > [data-role="mpi.widget.rows.line"] { align-self: stretch; border-radius: 4px; transition: background-color 0.12s var(--ease); }
[data-role="mpi.widget.auto"] { flex: none; padding: 1px 6px; border-radius: var(--r-chip, 6px); background: var(--fill-2); font: 500 10.5px/1.2 var(--sans); color: var(--t3); }
[data-role="mpi.widget.summary"] { min-height: 32px; padding: 5px 4px; background: transparent; border-bottom: 1px solid var(--l1); align-items: center; }
[data-role="mpi.widget.summary.label"] { position: relative; padding-left: 18px; flex: 1 1 0; min-width: 0; font: 400 11.5px/1.3 var(--sans); font-variant-numeric: tabular-nums; color: var(--t2); }
[data-role="mpi.widget.summary.label"]::before {
	content: ""; position: absolute; left: 7px; top: 50%; transform: translateY(-50%); width: 5px; height: 5px; border-radius: 50%; background: var(--t4);
}
[data-role="mpi.widget.summary"][data-mark="live"] [data-role="mpi.widget.summary.label"]::before { background: var(--accent); }
[data-role="mpi.widget.summary"][data-mark="error"] [data-role="mpi.widget.summary.label"]::before { background: var(--bad); }
[data-role="mpi.widget.summary.btn"] { flex: none; }
[data-role="mpi.widget.summary.collapse"] { width: 100%; height: 26px; border-radius: var(--r-chip, 6px); background: transparent; border-bottom: 1px solid var(--l1); justify-content: center; align-items: center; font: 500 11px/1 var(--sans); color: var(--t3); cursor: pointer; }
[data-role="mpi.widget.summary.collapse"]:hover { background: var(--fill-1); color: var(--t1); }
[data-role="omp.hud.activity"] {
	align-items: center;
}
[data-role="omp.hud.activity"] > :is([data-role="omp.working"], [data-role="omp.hint.retry"]) {
	flex: 1 1 0;
	min-width: 0;
	align-items: center;
	color: var(--t2);
	background: transparent;
}
[data-role="omp.hud.activity"] [data-role="omp.working.label"] {
	font: 600 13px/1.3 var(--sans);
	color: var(--t1);
}
[data-role="omp.hud.activity"] .sf-elapsed,
[data-role="mpi.composer.usage"] {
	flex: none;
	font: 12px/1 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t3);
	white-space: nowrap;
}
[data-role="mpi.composer.usage"] {
	margin-left: auto;
	padding: 0 4px;
}
[data-role="omp.composer.bar"]:has([data-role="mpi.composer.usage"]) > :is([data-role="omp.composer.send"], [data-role="omp.composer.stop"]) {
	margin-left: 6px;
}
[data-id="mpi.composer"][data-tone="pending"] {
	outline: 1px solid rgb(from var(--accent) r g b / 28%);
	outline-offset: -1px;
}
.sf-col[data-id="mpi.composer"]:has(+ [data-role="omp.status"]) > .sf-row[data-id="mpi.composer.bar"] {
	--mpi-cn-zero: calc(0px * var(--cn-gut));
	--mpi-rd-bar-m: calc(0px * var(--rd-measure));
	--mpi-sp-bar-m: calc(0px * var(--sp-side));
	margin-bottom: var(--mpi-cn-zero, var(--mpi-rd-bar-m, var(--mpi-sp-bar-m, -4px)));
}
[data-role="omp.status"] [data-role="omp.status.path"] .sf-t-path {
	color: var(--t3);
}
[data-role="omp.status"] [data-role="omp.status.path"] .sf-t-path .dir {
	color: var(--t4);
}
[data-role="omp.status"] [data-role="omp.status.path"]:hover .sf-t-path {
	color: inherit;
}
.sf-overlay[data-role="omp.autocomplete"].at-caret > .sf-ov-card.foot {
	width: min(640px, calc(100% - 16px));
}
.sf-overlay[data-role="omp.autocomplete"] .sf-list[data-mark="col-xs"] {
	--mpi-ac-label-w: min(14ch, 34%);
}
.sf-overlay[data-role="omp.autocomplete"] .sf-list[data-mark="col-sm"] {
	--mpi-ac-label-w: min(17ch, 36%);
}
.sf-overlay[data-role="omp.autocomplete"] .sf-list[data-mark="col-md"] {
	--mpi-ac-label-w: min(20ch, 38%);
}
.sf-overlay[data-role="omp.autocomplete"] .sf-list[data-mark="col-lg"] {
	--mpi-ac-label-w: min(24ch, 40%);
}
.sf-overlay[data-role="omp.autocomplete"] .sf-list[data-mark="col-xl"] {
	--mpi-ac-label-w: min(28ch, 42%);
}
.sf-overlay[data-role="omp.autocomplete"]
	.sf-list[data-mark^="col-"]
	.sf-item:has(> .sf-item-detail:not(:empty))
	> .sf-item-label {
	flex: 0 0 auto;
	width: var(--mpi-ac-label-w);
	min-width: 0;
}
.sf-overlay[data-role="omp.autocomplete"] .sf-ov-foot {
	padding: 8px 12px 10px;
	background: var(--fill-1);
}
[data-role="mpi.ac.foot"] {
	min-width: 0;
}
[data-role="mpi.ac.foot.head"] {
	align-items: center;
	min-width: 0;
}
[data-role="mpi.ac.foot.icon"] {
	flex: none;
	color: var(--accent-ink, var(--t2));
}
[data-role="mpi.ac.foot.icon"] .ico {
	width: 14px;
	height: 14px;
}
[data-role="mpi.ac.foot.label"] {
	flex: 1 1 0;
	min-width: 0;
	font: 600 12.5px/1.3 var(--sans);
	color: var(--t1);
}
[data-role="mpi.ac.foot.meta"] {
	flex: none;
	font: 11.5px/1 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t4);
}
[data-role="mpi.ac.foot.desc"] {
	font: 12.5px/1.45 var(--sans);
	color: var(--t2);
	line-clamp: 4;
	overflow: hidden;
}
[data-id="mpi.composer.bar"] > [data-role="omp.composer.model"] {
	flex: 0 1 auto;
	min-width: 0;
}
[data-id="mpi.composer.model.t"] {
	min-width: 0;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}
[data-id="mpi.composer.bar"][data-mark="narrow"] {
	gap: 2px !important;
}
[data-id="mpi.composer.bar"][data-mark="narrow"] > .sf {
	padding-inline: 4px !important;
	font-size: 12px;
}
[data-id="mpi.composer.bar"][data-mark="narrow"] [data-id="mpi.composer.model.ic"],
[data-id="mpi.composer.bar"][data-mark="narrow"] [data-id="mpi.composer.model.ch"] {
	display: none;
}
[data-id="mpi.composer.bar"][data-mark="compact"] {
	gap: 4px !important;
}
[data-id="mpi.composer.bar"] > .sf-row:is([data-role="omp.composer.model"], [data-role="omp.composer.effort"]),
[data-id="mpi.composer.bar"] > .sf-button[data-id="mpi.composer.widgets"] {
	--mpi-cn-rad: calc(0px * var(--cn-gut));
	--mpi-cn-pad: calc(10px + 0px * var(--cn-gut));
	border: 0;
	border-radius: var(--mpi-cn-rad, 6px);
	background: transparent;
	box-shadow: none;
	padding: 0 var(--mpi-cn-pad, 8px);
}
[data-id="mpi.composer.bar"] > .sf-button[data-id="mpi.composer.widgets"] {
	--mpi-cn-h: calc(26px + 0px * var(--cn-gut));
	--mpi-rd-h: calc(28px + 0px * var(--rd-measure));
	--mpi-sp-h: calc(26px + 0px * var(--sp-side));
	height: var(--mpi-cn-h, var(--mpi-rd-h, var(--mpi-sp-h, 24px)));
	color: var(--t2);
	font: 500 12px/1 var(--sans);
	font-family: inherit;
	font-size: inherit;
}
[data-id="mpi.composer.bar"] > .sf-row:is([data-role="omp.composer.model"], [data-role="omp.composer.effort"]):hover,
[data-id="mpi.composer.bar"] > .sf-button[data-id="mpi.composer.widgets"]:hover {
	background: var(--fill-2);
	color: var(--t1);
}
[data-id="mpi.composer.bar"] > .sf-button[data-id="mpi.composer.widgets"][data-mark="active"] {
	background: rgb(from var(--accent) r g b / 14%);
	color: var(--accent-ink, var(--accent));
	box-shadow: inset 0 0 0 1px rgb(from var(--accent) r g b / 28%);
}
[data-id="mpi.composer.bar"] > .sf-row[data-role="omp.composer.effort"] {
	position: relative;
}
[data-id="mpi.composer.bar"] > [data-role="omp.composer.model"] + [data-role="omp.composer.effort"]::before {
	--mpi-sp-div-x: calc(-1.5px + 0px * var(--sp-side));
	--mpi-cn-div-h: calc(0px * var(--cn-gut));
	content: "";
	position: absolute;
	left: var(--mpi-sp-div-x, -3.5px);
	top: 50%;
	transform: translateY(-50%);
	width: 1px;
	height: var(--mpi-cn-div-h, 14px);
	background: var(--l2);
	pointer-events: none;
}
.sf-card[data-role="omp.composer.chip"]:has(> .sf-card-body > .sf-button) {
	--mpi-cn-chip-pad: calc(0px * var(--cn-gut));
	grid-template-columns: auto auto auto;
	grid-template-rows: 1fr;
	column-gap: 8px;
	padding: var(--mpi-cn-chip-pad, 4px 6px 4px 4px);
}
.sf-card[data-role="omp.composer.chip"]:has(> .sf-card-body > .sf-button) > .sf-card-head {
	grid-column: 2;
	grid-row: 1;
	align-self: center;
}
.sf-card[data-role="omp.composer.chip"]:has(> .sf-card-body > .sf-button) > .sf-card-body > :first-child {
	grid-row: 1;
}
.sf-card[data-role="omp.composer.chip"]:has(> .sf-card-body > .sf-button) > .sf-card-body > .sf-button:nth-child(2) {
	grid-column: 3;
	grid-row: 1;
	align-self: center;
	width: 20px;
	height: 20px;
	padding: 0;
	border-radius: 6px;
	background: transparent;
	box-shadow: none;
	color: var(--t3);
}
.sf-card[data-role="omp.composer.chip"]:has(> .sf-card-body > .sf-button) > .sf-card-body > .sf-button:nth-child(2):hover {
	background: var(--fill-3);
	color: var(--t1);
}
[data-role="mpi.vim.bar"] {
	position: relative;
	flex: none;
	align-items: center;
	gap: 10px !important;
	--mpi-vim-w-sp: calc(100% - 2 * var(--sp-side));
	--mpi-vim-w-cn: calc(min(100%, 1040px) - var(--cn-gut) + 12px);
	width: var(--mpi-vim-w-sp, var(--mpi-vim-w-cn, min(var(--omp-w, 736px), calc(100% - 28px))));
	min-height: 40px;
	--mpi-vim-m-sp: 10px var(--sp-side) 10px;
	--mpi-vim-m-cn: 0 0 10px calc(max(0px, (100% - 1040px) / 2) + var(--cn-gut) - 12px);
	margin: var(--mpi-vim-m-sp, var(--mpi-vim-m-cn, 0 auto 10px));
	padding: 0 10px 0 14px;
	box-sizing: border-box;
	overflow: hidden;
	border-radius: 12px;
	background: light-dark(
		rgb(from var(--bg-2) r g b / 78%),
		rgb(from var(--bg-4) r g b / 62%)
	);
	backdrop-filter: blur(18px) saturate(1.15);
	-webkit-backdrop-filter: blur(18px) saturate(1.15);
	box-shadow: inset 0 0 0 1px light-dark(var(--l3), var(--l2));
	user-select: none;
	-webkit-user-select: none;
}
[data-role="mpi.vim.bar"]::before {
	content: "";
	position: absolute;
	left: 0;
	top: 8px;
	bottom: 8px;
	width: 2.5px;
	border-radius: 0 2px 2px 0;
	background: var(--accent);
}
[data-role="mpi.vim.badge"] {
	flex: none;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	height: 22px;
	padding: 0 7px;
	border-radius: 5px;
	background: var(--accent-tint);
	font: 700 11px/1 var(--tv-font, var(--mono));
	letter-spacing: 0.04em;
	color: var(--accent-ink, var(--accent));
	white-space: nowrap;
}
[data-role="mpi.vim.sep"] {
	flex: none;
	width: 1px !important;
	height: 14px !important;
	min-height: 14px;
	background: light-dark(var(--l2), var(--l1));
}
[data-role="mpi.vim.hints"] {
	flex: 0 1 auto;
	min-width: 0;
	align-items: center;
	gap: 12px !important;
	overflow: hidden;
}
[data-role="mpi.vim.hint"] {
	flex: none;
	align-items: center;
	gap: 5px !important;
}
[data-role="mpi.vim.kbd"] {
	flex: none;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	height: 20px;
	padding: 0 6px;
	border-radius: 5px;
	background: light-dark(var(--fill-2), rgba(255, 255, 255, 0.065));
	font: 600 11px/1 var(--tv-font, var(--mono));
	color: var(--t2);
	white-space: nowrap;
}
[data-role="mpi.vim.label"] {
	flex: none;
	font: 400 11.5px/1 var(--sans);
	color: var(--t3);
	white-space: nowrap;
}
[data-role="mpi.vim.draft"] {
	flex: 0 1 auto;
	min-width: 0;
	display: inline-flex;
	align-items: center;
	height: 20px;
	padding: 0 7px;
	border-radius: 5px;
	background: light-dark(var(--fill-1), rgba(255, 255, 255, 0.045));
	font: 400 11px/1 var(--sans);
	color: var(--t3);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
[data-role="mpi.vim.right"] {
	flex: none;
	margin-left: auto;
	align-items: center;
	gap: 10px !important;
}
[data-role="mpi.vim.usage"] {
	flex: none;
	align-items: center;
	gap: 6px !important;
	font: 11.5px/1 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t3);
	white-space: nowrap;
}
[data-role="mpi.vim.usage"] .sf-meter {
	flex: none;
	gap: 0;
}
[data-role="mpi.vim.exit"] {
	flex: none;
	align-items: center;
	gap: 5px !important;
	height: 24px;
	padding: 0 9px;
	border-radius: 6px;
	background: light-dark(var(--fill-2), rgba(255, 255, 255, 0.08));
	color: var(--t1);
	cursor: pointer;
	transition: background-color 0.14s var(--ease), color 0.14s var(--ease);
}
[data-role="mpi.vim.exit"]:hover {
	background: var(--accent-tint);
	color: var(--accent-ink, var(--accent));
}
[data-role="mpi.vim.exit.key"] {
	font: 700 11.5px/1 var(--tv-font, var(--mono));
	color: inherit;
}
[data-role="mpi.vim.exit.text"] {
	font: 600 11.5px/1 var(--sans);
	color: inherit;
}
.sf-card[data-role="omp.user"][data-mark="vim-target"] > .sf-card-body {
	box-shadow: inset 0 0 0 1.5px var(--accent);
}
[data-role="mpi.home.launcher"] {
	align-items: center;
	justify-content: center;
	width: min(100%, 736px);
	margin: auto;
	gap: 10px !important;
	padding: 36px 6px 54px;
	box-sizing: border-box;
}
[data-role="mpi.home.launcher"][data-mark="rows-2"] { padding-top: 66px; }
[data-role="mpi.home.brand"] {
	font: 600 28px/1.15 var(--sans);
	letter-spacing: -0.04em;
	color: var(--t1);
}
[data-role="mpi.home.brand"][data-mark="logo"] {
	font: 13px/1 var(--tv-font, var(--mono));
	letter-spacing: 0;
	white-space: pre;
}
[data-role="mpi.home.version"], [data-role="mpi.home.summary"] {
	font: 12px/1.4 var(--sans);
	color: var(--t3);
	text-align: center;
}
[data-role="mpi.home.launcher"] > [data-role="mpi.home.workdir"] {
	align-self: center !important;
	margin-inline: auto;
	max-width: 100%;
	color: var(--t2) !important;
	background: transparent !important;
	box-shadow: none !important;
}
[data-role="mpi.home.launcher"] > [data-role="mpi.home.workdir"]:hover {
	color: var(--t1) !important;
	background: var(--fill-2) !important;
}
[data-role="mpi.home.launcher"] > .sf-col[data-id="mpi.composer"] {
	width: 100%;
	box-sizing: border-box;
	margin: 0;
	border-radius: 16px;
	background: var(--bg-4);
	box-shadow: inset 0 0 0 1px var(--l2), 0 3px 12px rgb(0 0 0 / 6%);
	padding: 12px 14px;
	gap: 10px !important;
}
[data-role="mpi.home.launcher"] .sf-editor {
	flex: 1 1 auto;
	padding: 4px 6px;
	min-height: 44px;
	font: 14px/1.5 var(--sans);
}
[data-role="mpi.home.launcher"] .sf-row[data-id="mpi.composer.bar"] {
	align-items: center;
	margin: 0;
	padding: 0;
}
[data-role="mpi.home.launcher"] [data-id="mpi.composer.bar"] > .sf-row:is([data-role="omp.composer.model"], [data-role="omp.composer.effort"]) {
	align-items: center;
	gap: 6px;
	height: 26px;
	font: 500 12.5px/1 var(--sans);
	color: var(--t2);
}
[data-role="mpi.home.launcher"] [data-id="mpi.composer.bar"] > [data-role="omp.composer.model"] .sf-icon,
[data-role="mpi.home.launcher"] [data-id="mpi.composer.bar"] > [data-role="omp.composer.effort"] .sf-effort {
	width: 15px;
	height: 15px;
	flex: none;
}
[data-role="mpi.home.launcher"] [data-id="mpi.composer.bar"] > [data-role="omp.composer.model"] .sf-icon .ico {
	width: 14px;
	height: 14px;
}
[data-role="mpi.home.launcher"] [data-role="omp.composer.send"] {
	margin-left: auto;
	border-radius: 50%;
	width: 30px;
	height: 30px;
	justify-content: center;
	align-items: center;
	background: var(--fill-2);
}
[data-role="mpi.home.launcher"] [data-role="omp.composer.send"] .kbd { box-shadow: none; background: transparent; }
[data-role="mpi.home.launcher"] [data-role="omp.composer.send"].sf-act { background: var(--t1); color: var(--bg-4); }
[data-role="mpi.home.actions"] {
	justify-content: center;
	margin-top: 4px;
}
[data-role="mpi.home.actions"] .sf-button[data-size="sm"],
[data-role="mpi.home.actions"] .sf-button {
	color: var(--t2);
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
	border-radius: 7px;
	padding: 0 12px;
	height: 28px;
}
[data-role="mpi.home.actions"] .sf-button:hover { color: var(--t1); background: var(--fill-2); }
[data-role="omp.welcome"] { align-items: center; text-align: center; }
[data-role="omp.welcome"] [data-role="omp.welcome.wordmark"] {
	font: 600 23px/1.25 var(--sans) !important;
	letter-spacing: -0.025em;
}
[data-role="mpi.home.agents"] {
	flex: 1 1 0;
	width: min(1180px, 100%);
	height: 100%;
	min-height: 0;
	margin: 0 auto;
	padding: 40px 24px 16px;
	gap: 8px;
	box-sizing: border-box;
	overflow: hidden;
}
[data-role="mpi.home.agents"][data-mark="rows-2"] { padding-top: 70px; }
[data-role="mpi.home.agents"][data-mark="rows-3"] { padding-top: 100px; }
[data-role="mpi.home.agents"][data-mark="rows-4"] { padding-top: 130px; }
[data-role="mpi.home.agents"][data-mark="rows-5"] { padding-top: 160px; }
[data-role="mpi.agents.masthead"] {
	flex: none;
	align-items: center;
}
[data-role="mpi.agents.masthead-meta"] {
	margin-left: auto;
	font: 12px/1 var(--sans);
	color: var(--t3);
}
[data-role="mpi.agents.board"] {
	flex: 1 1 0;
	min-height: 0;
	overflow: hidden;
	border-radius: 14px;
	background: light-dark(var(--bg-2), var(--bg-4));
	box-shadow: inset 0 0 0 1px light-dark(var(--l3), var(--l2));
}
[data-role="mpi.home.split"] {
	flex: 1 1 0;
	min-height: 0;
	overflow-y: auto;
	align-content: stretch;
	align-items: stretch;
}
[data-role="mpi.home.roster-col"] {
	/* Older viewers ignore the inline ch basis on both panes. */
	flex: 1 1 340px;
	min-width: 0;
	min-height: 160px;
	overflow: hidden;
	box-shadow: inset -1px 0 0 var(--l2);
}
[data-role="mpi.agents.roster-head"] {
	flex: none;
	align-items: center;
	padding: 10px 14px;
	box-shadow: inset 0 -1px 0 var(--l1);
}
[data-role="mpi.agents.roster-title"] {
	font: 600 13px/1 var(--sans);
	color: var(--t1);
}
[data-role="mpi.agents.roster-actions"] {
	margin-left: auto;
	align-items: center;
}
[data-role="mpi.home.roster-pane"] {
	flex: 1 1 0;
	min-height: 0;
}
[data-role="mpi.home.roster-pane"] > .sf-scroll-view {
	padding: 8px;
}
[data-role="mpi.agents.group"] {
	align-items: center;
	padding: 8px 8px 4px;
	font: 600 11px/1.2 var(--sans);
	letter-spacing: 0.04em;
}
[data-role="mpi.agents.group-count"] {
	margin-left: auto;
	font-variant-numeric: tabular-nums;
}
[data-role="mpi.agents.row"],
[data-role="mpi.agents.row.selected"] {
	align-items: center;
	padding: 7px 10px;
	border-radius: 8px;
	font: 13px/1.3 var(--sans);
	color: var(--t2);
	transition: background-color 0.14s var(--ease), color 0.14s var(--ease);
}
[data-role="mpi.agents.row"]:hover {
	background: var(--fill-1);
	color: var(--t1);
}
[data-role="mpi.agents.row.selected"] {
	background: var(--fill-2);
	color: var(--t1);
	box-shadow: inset 2px 0 0 var(--accent);
}
[data-role="mpi.agents.row"][data-mark^="tab-color-"] {
	background: rgb(from var(--mpi-tab-c) r g b / 10%);
	box-shadow: inset 3px 0 0 rgb(from var(--mpi-tab-c) r g b / 82%);
}
[data-role="mpi.agents.row"][data-mark^="tab-color-"]:hover {
	background: rgb(from var(--mpi-tab-c) r g b / 16%);
	box-shadow: inset 3px 0 0 var(--mpi-tab-c);
	color: var(--t1);
}
[data-role="mpi.agents.row.selected"][data-mark^="tab-color-"] {
	background: rgb(from var(--mpi-tab-c) r g b / 16%);
	box-shadow:
		inset 3px 0 0 var(--mpi-tab-c),
		inset 0 0 0 1px rgb(from var(--mpi-tab-c) r g b / 32%);
	color: var(--t1);
}
[data-role="mpi.agents.color-badge"][data-mark^="tab-color-"] {
	display: inline-flex;
	align-items: center;
	gap: 5px;
	color: color-mix(in srgb, var(--mpi-tab-c) 76%, var(--t1)) !important;
	background: rgb(from var(--mpi-tab-c) r g b / 14%) !important;
	box-shadow: inset 0 0 0 1px rgb(from var(--mpi-tab-c) r g b / 28%) !important;
}
[data-role="mpi.agents.color-badge"][data-mark^="tab-color-"]::before {
	content: "";
	flex: none;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--mpi-tab-c);
}
[data-role="mpi.agents.row-glyph"] {
	flex: none;
	width: 14px;
	height: 14px;
}
[data-role="mpi.agents.row-glyph"] .ico {
	width: 13px;
	height: 13px;
}
[data-role="mpi.agents.row-provider"] {
	flex: none;
	width: 14px;
	height: 14px;
}
[data-role="mpi.agents.row-provider"] .ico {
	width: 13px;
	height: 13px;
}
[data-role="mpi.agents.group"] .sf-icon {
	width: 13px;
	height: 13px;
}
[data-role="mpi.agents.group"] .sf-icon .ico {
	width: 12px;
	height: 12px;
}
[data-role="mpi.agents.msg.tools"] .sf-icon {
	width: 13px;
	height: 13px;
}
[data-role="mpi.agents.msg.tools"] .sf-icon .ico {
	width: 12px;
	height: 12px;
}
[data-role="mpi.agents.detail-meta"] .sf-icon {
	width: 14px;
	height: 14px;
}
[data-role="mpi.agents.detail-meta"] .sf-icon .ico {
	width: 13px;
	height: 13px;
}
[data-role="mpi.agents.row-title"] {
	flex: 1 1 0;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
}
[data-role="mpi.agents.row-meta"] {
	flex: none;
	font: 11.5px/1 var(--sans);
	font-variant-numeric: tabular-nums;
}
[data-role="mpi.home.detail-pane"] {
	flex: 1 1 510px;
	min-width: 0;
	min-height: 330px;
	overflow: hidden;
	padding: 12px 16px;
}
[data-role="mpi.agents.meter-row"] {
	flex: none;
	align-items: center;
}
[data-role="mpi.agents.meter-label"] {
	flex: none;
	width: 46px;
	font: 500 12px/1 var(--sans);
}
[data-role="mpi.agents.meter-row"] .sf-meter {
	width: auto;
	min-width: 0;
}
[data-role="mpi.agents.meter-row"] .sf-mt-total {
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}
[data-role="mpi.agents.detail-head"] {
	flex: none;
	align-items: center;
}
[data-role="mpi.agents.detail-title"] {
	flex: 1 1 0;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	font: 600 15px/1.3 var(--sans);
	color: var(--t1);
}
[data-role="mpi.agents.detail-meta"] {
	flex: none;
	font: 12px/1.3 var(--sans);
	color: var(--t3);
}
[data-role="mpi.agents.detail-tail"] {
	flex: 1 1 0;
	min-height: 0;
}
[data-role="mpi.agents.detail-tail"] > .sf-scroll-view {
	padding-right: 10px;
}
[data-role="mpi.agents.detail-tail"] .md {
	font-size: 13px;
	line-height: 1.48;
}
[data-role="mpi.agents.detail-tail"] .md :is(h1, h2, h3, h4) {
	font-size: 13.5px;
	line-height: 1.35;
	margin: 6px 0 3px;
}
[data-role="mpi.agents.detail-tail"] .md p {
	margin: 3px 0;
}
[data-role="mpi.agents.detail-tail"] .md :is(ul, ol) {
	margin: 3px 0;
	padding-left: 18px;
}
[data-role="mpi.agents.detail-tail"] .md pre {
	margin: 4px 0;
	font-size: 12px;
}
[data-role="mpi.agents.msg.user"],
[data-role="mpi.agents.msg.user.dim"] {
	padding: 8px 12px;
	border-radius: 8px;
	background: light-dark(var(--fill-2), var(--fill-1));
	box-shadow: inset 3px 0 0 var(--accent);
	font: 13px/1.45 var(--sans);
	color: var(--t1);
}
[data-role="mpi.agents.msg.user.dim"] {
	box-shadow: inset 3px 0 0 var(--l3);
	color: var(--t3);
}
[data-role="mpi.agents.msg.tools"] {
	padding: 2px 6px;
	font: 12px/1.3 var(--tv-font, var(--mono));
	color: var(--t3);
}
[data-role="mpi.agents.msg.assistant"] {
	padding: 2px 4px;
	color: var(--t1);
}
[data-role="mpi.agents.msg.assistant.dim"] {
	padding: 2px 4px;
	opacity: 0.78;
}
[data-role="mpi.agents.footer"] {
	flex: none;
	align-items: center;
	padding: 8px 14px;
	box-shadow: inset 0 1px 0 var(--l1);
	font: 12px/1 var(--sans);
}
[data-role="mpi.agents.hint"] { align-items: center; }
[data-role="mpi.agents.detail-meta"] { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
[data-role="mpi.widget-drawer.split"] {
	position: absolute;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
	pointer-events: none;
	border: none !important;
	border-radius: 0 !important;
	background: transparent !important;
	box-shadow: none !important;
}
[data-role="mpi.widget-drawer.split"][data-mark="rows-1"] { top: calc(32px + var(--tv-py, 6px)); }
[data-role="mpi.widget-drawer.split"][data-mark="rows-2"] { top: calc(62px + var(--tv-py, 6px)); }
[data-role="mpi.widget-drawer.split"][data-mark="rows-3"] { top: calc(92px + var(--tv-py, 6px)); }
[data-role="mpi.widget-drawer.split"][data-mark="rows-4"] { top: calc(122px + var(--tv-py, 6px)); }
[data-role="mpi.widget-drawer.split"][data-mark="rows-5"] { top: calc(152px + var(--tv-py, 6px)); }
[data-role="mpi.widget-drawer.split"] > .sf-split-box {
	flex: 1 1 auto !important;
	height: 100% !important;
	pointer-events: none;
	border: none !important;
	border-radius: 0 !important;
	background: transparent !important;
	box-shadow: none !important;
}
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-pane:first-child,
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-pane:first-child > .sf-split-body {
	pointer-events: none !important;
	background: transparent !important;
	padding: 0 !important;
	overflow: hidden !important;
}
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-handle {
	pointer-events: auto !important;
	width: 1px !important;
	background: var(--l2);
}
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-handle::before {
	content: "";
	position: absolute;
	top: 0;
	bottom: 0;
	left: -5px;
	right: -5px;
}
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-pane:last-child {
	pointer-events: auto !important;
	background-color: var(--bg-3);
	background-image:
		linear-gradient(var(--fill-1), var(--fill-1)),
		linear-gradient(var(--tv-bg, transparent), var(--tv-bg, transparent));
}
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-pane:last-child:has([data-mark*="floating"]) {
	box-shadow: -10px 0 28px light-dark(rgba(0, 0, 0, 0.12), rgba(0, 0, 0, 0.42));
}
[data-role="mpi.widget-drawer.split"] > .sf-split-box > .sf-split-pane:last-child > .sf-split-body {
	padding: 0 !important;
	gap: 0 !important;
	overflow: hidden !important;
}
[data-role="mpi.widget-drawer.panel"] {
	flex: 1 1 auto;
	width: 100%;
	height: 100%;
	min-width: 0;
	min-height: 0;
	overflow: hidden;
}
[data-role="mpi.widget-drawer.head"] {
	flex: none;
	min-height: 36px;
	padding: 4px 16px 4px 14px;
	box-shadow: inset 0 -1px 0 var(--l1);
}
[data-role="mpi.widget-drawer.ic"] {
	flex: none;
	color: var(--t3);
}
[data-role="mpi.widget-drawer.title"] {
	flex: none;
	font: 600 12px/1.2 var(--sans);
	color: var(--t1);
}
[data-role="mpi.widget-drawer.meta"] {
	flex: none;
	padding: 2px 7px;
	border-radius: 999px;
	background: var(--fill-2);
	font: 500 10.5px/1.15 var(--sans);
	font-variant-numeric: tabular-nums;
	color: var(--t3);
}
[data-role="mpi.widget-drawer.action"] {
	flex: none;
	font-size: 11px;
	color: var(--t3);
}
[data-role="mpi.widget-drawer.body"] {
	flex: 1 1 0;
	min-width: 0;
	min-height: 0;
	overflow-y: auto;
	overflow-x: hidden;
	scrollbar-width: thin;
}
[data-role="mpi.widget-drawer"] > .sf-ov-card {
	--ov-size: min(440px, calc(100vw - 24px));
	background-color: var(--bg-3);
	background-image:
		linear-gradient(var(--fill-1), var(--fill-1)),
		linear-gradient(var(--tv-bg, transparent), var(--tv-bg, transparent));
}
[data-role="mpi.widget-drawer"] > .sf-ov-card > .sf-ov-head {
	min-height: 36px;
	padding: 6px 16px 6px 14px;
	gap: 8px;
}
[data-role="mpi.widget-drawer"] > .sf-ov-card > .sf-ov-body {
	display: flex;
	flex-direction: column;
	padding: 0;
	gap: 0;
}
:is([data-role="mpi.widget-drawer.body"], [data-role="mpi.widget-drawer"]) .sf-card[data-role="mpi.widget.card"] {
	border-radius: 0;
	background: transparent;
	box-shadow: inset 0 -1px 0 var(--l1);
}
:is([data-role="mpi.widget-drawer.body"], [data-role="mpi.widget-drawer"]) .sf-card[data-role="mpi.widget.card"] > .sf-card-head {
	min-height: 34px;
	padding: 6px 18px 6px 14px;
}
:is([data-role="mpi.widget-drawer.body"], [data-role="mpi.widget-drawer"]) .sf-card[data-role="mpi.widget.card"] > .sf-card-body {
	padding: 2px 18px 12px 14px;
	gap: 4px;
	box-shadow: none;
}
:is([data-role="mpi.widget-drawer.body"], [data-role="mpi.widget-drawer"]) [data-role="mpi.widget.line"] {
	font-size: 12px;
	line-height: 1.52;
}
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget-drawer.head"] {
	padding: 4px 6px 4px 10px;
}
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] .sf-card[data-role="mpi.widget.card"] > .sf-card-head {
	padding: 6px 10px;
}
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] .sf-card[data-role="mpi.widget.card"] > .sf-card-body {
	padding: 2px 10px 10px;
}
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"][data-mark="indent-1"] { padding-left: 6px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"][data-mark="indent-2"] { padding-left: 12px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"][data-mark="indent-3"] { padding-left: 18px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"][data-mark="indent-4"] { padding-left: 24px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"].sf-act[data-mark="indent-1"] { padding-left: 12px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"].sf-act[data-mark="indent-2"] { padding-left: 18px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"].sf-act[data-mark="indent-3"] { padding-left: 24px; }
[data-role="mpi.widget-drawer.panel"][data-mark*="compact"] [data-role="mpi.widget.line"].sf-act[data-mark="indent-4"] { padding-left: 30px; }
.sf-overlay.sz-sm[data-role="mpi.tui.overlay"] > .sf-ov-card,
.sf-overlay.sz-md[data-role="mpi.tui.overlay"] > .sf-ov-card,
.sf-overlay.sz-lg[data-role="mpi.tui.overlay"] > .sf-ov-card,
.sf-overlay.sz-sm[data-role="mpi.tui.overlay.bottom-right"] > .sf-ov-card,
.sf-overlay.sz-md[data-role="mpi.tui.overlay.bottom-right"] > .sf-ov-card,
.sf-overlay.sz-lg[data-role="mpi.tui.overlay.bottom-right"] > .sf-ov-card {
	width: auto;
	min-width: 0;
	max-width: calc(100% - 16px);
}
.sf-overlay.at-bottom[data-role="mpi.tui.overlay.bottom-right"] {
	align-items: flex-end;
	justify-content: flex-end;
	padding: 12px 18px 184px 12px;
}
.sf-overlay[data-role="mpi.tui.overlay"] > .sf-ov-card > .sf-ov-body,
.sf-overlay[data-role="mpi.tui.overlay.bottom-right"] > .sf-ov-card > .sf-ov-body {
	padding: 10px 14px;
}
.sf-overlay[data-role="mpi.tui.overlay.bottom-right"] > .sf-ov-card > .sf-ov-body {
	padding: 6px 8px;
}
.sf-overlay[data-role="mpi.tui.overlay.full"] > .sf-ov-card > .sf-ov-body {
	padding: 6px 10px;
}
.sf-rows > .sf-rows-mark {
	display: none !important;
}
[data-role="mpi.tui.rows"],
[data-role="mpi.custom-entry"] {
	flex: none;
}
[data-role="omp.jobs.run"] > .sf-code {
	background: none;
	box-shadow: none;
	border-radius: 0;
}
[data-role="omp.jobs.run"] > .sf-code > .sf-code-head {
	display: none;
}
[data-role="omp.jobs.run"] > .sf-code > .sf-code-body {
	padding: 0;
}
[data-role="omp.jobs.run"] > .sf-code .sf-lt {
	padding-left: 0;
}
[data-role="omp.jobs.run"][data-tone="error"] {
	box-shadow: inset 0 0 0 1px rgb(from var(--omp-error, var(--bad)) r g b / 45%);
}
[data-role="omp.jobs.run"][data-tone="warning"] {
	box-shadow: inset 0 0 0 1px var(--warn-ring, rgb(from var(--warn) r g b / 45%));
}
[data-role="omp.jobs.run"][data-tone="pending"] {
	box-shadow: inset 0 0 0 1px rgb(from var(--live, var(--accent)) r g b / 40%);
}
[data-role="omp.jobs.run"] > [data-role="omp.run.foot"] {
	align-items: center;
	font: 500 12px/16px var(--sans);
}
[data-role="omp.jobs.run"] [data-role="omp.run.facts"] {
	margin-left: auto;
	font-variant-numeric: tabular-nums;
}
[data-role="omp.assistant"] {
	--sf-reply-gap: 4px;
	gap: 4px !important;
	position: relative;
}
[data-role="omp.user"],
[data-role="omp.jobs.run"],
[data-role="mpi.custom-entry"],
.sf-card[data-chat-part="note"],
.sf-tool {
	position: relative;
}
[data-role="mpi.vim.pin"] {
	position: absolute !important;
	left: 0;
	top: 0;
	width: 1px;
	height: 1px;
	margin: 0 !important;
	padding: 0 !important;
	border: 0 !important;
	pointer-events: none;
}
${VIM_SCROLL_PIN_PERCENT_RULES}
[data-role="omp.assistant"] > [data-role="omp.turn.usage"] {
	top: calc(100% + 2px);
	padding-top: 0;
}
[data-role="omp.assistant"] > [data-role="omp.user.tools"] {
	top: calc(100% + 22px);
	padding-top: 0;
}
[data-role="mpi.notice.mono"] {
	font: 12.5px/1.45 var(--tv-font, var(--mono));
	white-space: pre;
	overflow-x: auto;
	padding: 10px 14px;
	border-radius: 12px;
	background: var(--bg-4);
	box-shadow: inset 0 0 0 1px var(--l1);
}
[data-id="mpi.picker.tabs"] .pk-row .pk-label { color: var(--t2); }
[data-id="mpi.picker.tabs"] .pk-row[data-tone="muted"] .pk-label { color: var(--t3); }
[data-id="mpi.picker.tabs"] .pk-row:is(.sel, .selected, .on, :hover) .pk-label { color: var(--t1); }
[data-id="mpi.picker.tabs"] .pk-row:has(.pk-badge[title^="Tab color: "]) {
	background: linear-gradient(
		to bottom,
		transparent 1px,
		rgb(from var(--mpi-tab-c) r g b / 10%) 1px,
		rgb(from var(--mpi-tab-c) r g b / 10%) calc(100% - 1px),
		transparent calc(100% - 1px)
	);
}
[data-id="mpi.picker.tabs"] .pk-row:has(.pk-badge[title^="Tab color: "])::before {
	content: "";
	position: absolute;
	left: 3px;
	top: 5px;
	bottom: 5px;
	width: 3px;
	border-radius: 99px;
	background: rgb(from var(--mpi-tab-c) r g b / 82%);
}
[data-id="mpi.picker.tabs"] .pk-row:not(.grp):has(.pk-badge[title^="Tab color: "]):hover {
	background: linear-gradient(
		to bottom,
		transparent 1px,
		rgb(from var(--mpi-tab-c) r g b / 16%) 1px,
		rgb(from var(--mpi-tab-c) r g b / 16%) calc(100% - 1px),
		transparent calc(100% - 1px)
	);
}
[data-id="mpi.picker.tabs"] .pk-row.sel:has(.pk-badge[title^="Tab color: "]),
[data-id="mpi.picker.tabs"] .pk-row.sel:has(.pk-badge[title^="Tab color: "]):hover {
	background: rgb(from var(--mpi-tab-c) r g b / 14%);
	box-shadow: inset 0 0 0 1px rgb(from var(--mpi-tab-c) r g b / 32%);
}
[data-id="mpi.picker.tabs"] .pk-row.sel:has(.pk-badge[title^="Tab color: "])::before,
[data-id="mpi.picker.tabs"] .pk-row:has(.pk-badge[title^="Tab color: "]):hover::before {
	background: var(--mpi-tab-c);
}
[data-id="mpi.picker.tabs"] .pk-badge[title^="Tab color: "] {
	gap: 5px;
	color: color-mix(in srgb, var(--mpi-tab-c) 76%, var(--t1));
	background: rgb(from var(--mpi-tab-c) r g b / 12%);
	box-shadow: inset 0 0 0 1px rgb(from var(--mpi-tab-c) r g b / 22%);
}
[data-id="mpi.picker.tabs"] .pk-badge[title^="Tab color: "]::before {
	content: "";
	flex: none;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--mpi-tab-c);
}
[data-role="mpi.home.agents"] :is(.sf-spinner, .sf-badge, [data-role="mpi.agents.row-meta"]) {
	color: var(--t2) !important;
}
[data-role="mpi.home.agents"] .sf-badge:not([data-role="mpi.agents.color-badge"]) { background: var(--fill-1) !important; box-shadow: none !important; }
[data-role="mpi.home.agents"] .sf-button.accent { background: var(--fill-2); color: var(--t1); }
[data-role="mpi.dlg.body"] {
	font: 13px/1.55 var(--sans);
	color: var(--t2);
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}
[data-role="mpi.dlg.desc"] {
	font: 12.5px/1.45 var(--sans);
	color: var(--t3);
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}
[data-role="mpi.dlg.foot"] {
	width: 100%;
}
[data-role="mpi.dlg.hint"] {
	font: 11.5px/1 var(--sans);
	color: var(--t3);
}
[data-role="mpi.dlg.confirm"] .sf-button[data-mark="focused"] {
	outline: 2px solid rgb(from var(--accent) r g b / 45%);
	outline-offset: 1px;
}
[data-role="mpi.dlg.confirm"] .sf-button.danger[data-mark="focused"] {
	outline-color: rgb(from var(--bad) r g b / 48%);
}
[data-role="mpi.dlg.list"] {
	margin: -4px -6px;
}
[data-role="mpi.dlg.input"],
[data-role="mpi.dlg.editor"] {
	width: 100%;
	box-sizing: border-box;
}
[data-role="mpi.dlg.editor"] {
	min-height: 120px;
	padding: 8px 10px;
	border-radius: var(--r-ctl, 6px);
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l2);
}
[data-role="mpi.dlg.editor"].focused {
	background: transparent;
	box-shadow: inset 0 0 0 1px var(--accent);
}
[data-role="mpi.dlg.warn"] {
	font: 12px/1.4 var(--sans);
}
[data-role="mpi.fork.preview"] {
	gap: 10px !important;
}
[data-role="mpi.fork.preview.msg"] {
	font: 13px/1.55 var(--sans);
	color: var(--t1);
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	padding: 10px 12px;
	border-radius: 8px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
}
[data-id="mpi.picker.scoped-models"] .pk-row[data-tone="muted"] .pk-label {
	color: var(--t3);
}
[data-id="mpi.picker.scoped-models"] .pk-row:is(.sel, .selected, :hover) .pk-label {
	color: var(--t1);
}
[data-role="mpi.dlg.loader"] .sf-ov-body {
	gap: 10px;
}
[data-role="mpi.dlg.loader.spin"] {
	font: 13px/1.4 var(--sans);
}
[data-role="mpi.dlg.loader.bar"] {
	width: 100%;
}
[data-role="mpi.dlg.switch-list"] {
	gap: 4px !important;
}
[data-role="mpi.dlg.switch-list"] .sf-switch {
	padding: 8px 10px;
	border-radius: 8px;
	transition: background-color 0.14s var(--ease);
}
[data-role="mpi.dlg.switch-list"] .sf-switch:hover,
[data-role="mpi.dlg.switch-list"] .sf-switch[data-mark="selected"] {
	background: var(--fill-1);
}
[data-role="mpi.dlg.url-box"] {
	padding: 8px 10px;
	border-radius: 8px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
}
[data-role="mpi.dlg.url-text"] {
	font: 12px/1.4 var(--tv-font, var(--mono));
	word-break: break-all;
	min-width: 0;
}
[data-role="mpi.dlg.code-box"] {
	padding: 10px 12px;
	border-radius: 8px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l2);
}
[data-role="mpi.dlg.code-label"] {
	font: 12px/1.2 var(--sans);
	color: var(--t3);
}
[data-role="mpi.dlg.code-value"] {
	font: 700 18px/1.2 var(--tv-font, var(--mono));
	letter-spacing: 0.08em;
	color: var(--t1);
}
[data-role="mpi.dlg.kv"] {
	padding: 8px 12px;
	border-radius: 8px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
}
.sf-overlay.at-bottom[data-role="mpi.dlg.vim-preview"] {
	align-items: flex-end;
	justify-content: flex-end;
	padding: 12px 18px 84px 12px;
}
.sf-overlay.at-bottom[data-role="mpi.dlg.vim-preview"] > .sf-ov-card {
	width: min(380px, calc(100% - 24px));
}
.sf-overlay.at-bottom[data-role="mpi.dlg.vim-preview"] > .sf-ov-card > .sf-ov-body {
	padding: 6px 8px;
}
.sf-overlay.at-bottom[data-role="mpi.dlg.console-notice"] {
	align-items: center;
	justify-content: flex-end;
	padding: 12px 18px 184px 18px;
}
.sf-overlay.at-bottom[data-role="mpi.dlg.console-notice"] > .sf-ov-card {
	width: min(560px, calc(100% - 36px));
}
[data-role="mpi.dlg.console-body"] {
	font: 12px/1.48 var(--tv-font, var(--mono));
	color: var(--t1);
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	max-height: 240px;
	overflow-y: auto;
	padding: 8px 10px;
	border-radius: 8px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
}
[data-role="mpi.dlg.typed-word"] {
	font: 600 12.5px/1.4 var(--sans);
}
[data-role="mpi.dlg.prompt"] {
	font: 600 15px/1.4 var(--sans);
	letter-spacing: -0.015em;
	color: var(--t1);
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}
[data-role="mpi.dlg.sub"] {
	font: 12px/1.45 var(--sans);
	color: var(--t3);
}
[data-role="mpi.dlg.columns"] {
	display: flex;
	align-items: stretch;
	gap: 14px !important;
	width: 100%;
}
[data-role="mpi.dlg.columns"] > :first-child {
	flex: 1.18 1 0;
	min-width: 0;
}
[data-role="mpi.dlg.columns"] > :last-child {
	flex: 0.88 1 0;
	min-width: 0;
}
[data-role="mpi.dlg.options"] {
	gap: 6px !important;
	align-items: stretch !important;
	width: 100%;
}
[data-role="mpi.dlg.option"] {
	width: 100%;
	box-sizing: border-box;
	padding: 9px 11px;
	border-radius: 10px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
	cursor: pointer;
	gap: 4px !important;
	transition: background-color 140ms var(--ease), box-shadow 140ms var(--ease);
}
[data-role="mpi.dlg.option"]:hover {
	background: var(--fill-2);
	box-shadow: inset 0 0 0 1px var(--l2);
}
[data-role="mpi.dlg.option"][data-mark="focused"] {
	background: var(--fill-2);
	box-shadow: inset 0 0 0 1px var(--l2);
}
[data-role="mpi.dlg.option"][data-mark="selected"] {
	background: rgb(from var(--accent) r g b / 10%);
	box-shadow: inset 0 0 0 1px rgb(from var(--accent) r g b / 52%);
}
[data-role="mpi.dlg.option.label"] {
	font: 550 13px/1.35 var(--sans);
	color: var(--t1);
}
[data-role="mpi.dlg.option.desc"] {
	font: 12px/1.45 var(--sans);
	color: var(--t3);
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}
[data-role="mpi.dlg.preview"] {
	padding: 12px 14px;
	border-radius: 10px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
	max-height: 290px;
	overflow-y: auto;
	box-sizing: border-box;
	gap: 8px !important;
}
[data-role="mpi.dlg.preview.head"] {
	font: 600 11.5px/1.25 var(--sans);
	letter-spacing: 0.02em;
	color: var(--t3);
	padding-bottom: 7px;
	box-shadow: inset 0 -1px var(--l1);
}
[data-role="mpi.dlg.composer"] {
	padding: 8px 10px;
	border-radius: 10px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l2);
	gap: 8px !important;
	transition: box-shadow 140ms var(--ease), background-color 140ms var(--ease);
}
[data-role="mpi.dlg.composer"][data-mark="focused"] {
	background: transparent;
	box-shadow: inset 0 0 0 1px var(--accent);
}
[data-role="mpi.dlg.editor.compact"] {
	width: 100%;
	box-sizing: border-box;
	min-height: 44px;
	padding: 2px;
	background: transparent;
	box-shadow: none;
}
[data-role="mpi.dlg.review-list"] {
	gap: 0 !important;
	border-radius: 10px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
	overflow: hidden;
	width: 100%;
}
[data-role="mpi.dlg.review-row"] {
	padding: 10px 12px;
	gap: 6px !important;
}
[data-role="mpi.dlg.review-row"] + [data-role="mpi.dlg.review-row"] {
	box-shadow: inset 0 1px var(--l1);
}
.sf-overlay.at-bottom[data-role="mpi.dlg.minimized"] {
	padding-bottom: 18px;
}
.sf-overlay.at-bottom[data-role="mpi.dlg.minimized"] > .sf-ov-card {
	width: min(460px, calc(100% - 24px));
	border-radius: 14px;
}
.sf-overlay.at-bottom[data-role="mpi.dlg.minimized"] > .sf-ov-card > .sf-ov-body {
	padding: 8px 12px;
	gap: 8px;
}
[data-role="mpi.dlg.sheet"][data-mark="narrow"] .sf-ov-foot .sf-button {
	min-height: 38px;
	padding: 0 12px;
}
[data-role="mpi.dlg.sheet"][data-mark="narrow"] [data-role="mpi.dlg.option"] {
	padding: 11px 12px;
}
[data-role="mpi.dlg.sheet"][data-mark="narrow"] .sf-tabs.seg .sf-tab {
	height: 32px;
	padding: 0 10px;
}
`);

export const MPI_DRAFT_STYLESHEET = compactTspCss(`
/* Tern clips the running comet to the track, which also clips its threshold icon. */
[data-tone="pending"] [data-role="omp.composer.context"] .sf-mt-track:has(.sf-mt-mark) {
	overflow: visible !important;
	clip-path: inset(-20px -6px -4px);
}
[data-role="omp.composer.context"] .sf-mt-track { right: 42px !important; }
[data-role="omp.composer.context"] .sf-mt-lbl {
	left: clamp(16px, calc(var(--sf-meter, 0) * (100% - 42px)), calc(100% - 58px)) !important;
}
[data-role="omp.composer.context"][data-mark="start"] .sf-mt-lbl { left: 16px !important; }
[data-role="omp.composer.context"][data-mark="end"] .sf-mt-lbl { left: calc(100% - 58px) !important; }
@media (max-width: 600px) {
	[data-role="omp.composer.context"] {
		top: -18px !important;
		bottom: auto !important;
		height: 23px !important;
	}
	[data-role="omp.composer.context"] .sf-mt-track { top: 18px !important; }
	[data-role="omp.composer.context"] :is(.sf-mt-lbl, .sf-mt-total) { top: 4px !important; }
}
[data-role="omp.hud.activity"]:has(+ [data-id="mpi.composer"] > [data-role="omp.composer.context"]) {
	padding-bottom: 6px;
}
[data-role="mpi.context.details"] {
	border: 1px solid var(--l1);
	border-radius: 12px;
	padding: 8px 12px;
	margin-bottom: 18px;
	background: var(--fill-1);
	color: var(--t2);
	font: 12px/1.5 var(--sans);
	font-variant-numeric: tabular-nums;
}
[data-id="mpi.context.counts"] { flex: 1 1 0; min-width: 0; }
[data-id="mpi.context.close"] { flex: none; }
[data-role="omp.composer.bar"]:not(:has([data-role="mpi.composer.usage"])) > [data-id="mpi.composer.expand"] {
	margin-left: auto;
}
[data-role="omp.composer.bar"]:has([data-id="mpi.composer.expand"]) > :is([data-role="omp.composer.send"], [data-role="omp.composer.stop"]) {
	margin-left: 6px;
}
[data-id="mpi.composer.bar"] > .sf-button.sm.only-ic[data-id="mpi.composer.expand"] {
	--mpi-cn-rad: calc(0px * var(--cn-gut));
	--mpi-cn-h: calc(26px + 0px * var(--cn-gut));
	--mpi-rd-h: calc(28px + 0px * var(--rd-measure));
	--mpi-sp-h: calc(26px + 0px * var(--sp-side));
	height: var(--mpi-cn-h, var(--mpi-rd-h, var(--mpi-sp-h, 24px)));
	width: var(--mpi-cn-h, var(--mpi-rd-h, var(--mpi-sp-h, 24px)));
	min-width: var(--mpi-cn-h, var(--mpi-rd-h, var(--mpi-sp-h, 24px)));
	padding: 0 !important;
	border: 0;
	border-radius: var(--mpi-cn-rad, 6px);
	background: transparent;
	box-shadow: none;
	color: var(--t3);
}
[data-id="mpi.composer.bar"] > .sf-button.sm.only-ic[data-id="mpi.composer.expand"]:hover {
	background: var(--fill-2);
	color: var(--t1);
}
[data-role="omp.composer.send"] > .sf-icon[data-role="mpi.composer.send.ic"] {
	display: none;
}
.sf-overlay.sz-full[data-role="mpi.draft.sheet"] > .sf-ov-card {
	display: flex;
	flex-direction: column;
}
.sf-overlay.sz-full[data-role="mpi.draft.sheet"] > .sf-ov-card > .sf-ov-body {
	flex: 1 1 0;
	min-height: 0;
	display: flex;
	flex-direction: column;
	gap: 8px;
	padding: 12px 14px;
}
.sf-overlay.sz-full[data-role="mpi.draft.sheet"] .sf-editor[data-role="mpi.draft.editor"] {
	flex: 1 0 auto;
	min-height: 180px;
	width: 100%;
	box-sizing: border-box;
	padding: 10px 12px;
	border-radius: 10px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l2);
	font-size: 14px;
	line-height: 1.55;
}
.sf-overlay.sz-full[data-role="mpi.draft.sheet"] .sf-editor.focused[data-role="mpi.draft.editor"] {
	box-shadow: inset 0 0 0 1px var(--accent);
}
[data-role="mpi.draft.foot"] {
	width: 100%;
	align-items: center;
}
[data-role="mpi.draft.hint"] {
	font: 12px/1.3 var(--sans);
}
@media (max-width: 600px) {
	[data-id="mpi.composer.bar"] > .sf-button.sm.only-ic[data-id="mpi.composer.expand"] {
		width: 32px;
		min-width: 32px;
		height: 32px;
		padding: 0 !important;
		border-radius: 10px;
		background: var(--fill-2);
		color: var(--t2);
	}
	[data-id="mpi.composer.bar"] > .sf-row[data-role="omp.composer.send"] {
		padding-inline: 0 !important;
	}
	[data-role="omp.composer.send"] .kbd {
		display: none;
	}
	[data-role="omp.composer.send"] > .sf-icon[data-role="mpi.composer.send.ic"] {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 32px;
		height: 32px;
		border-radius: 999px;
		background: var(--fill-2);
		color: var(--t3);
	}
	[data-role="omp.composer.send"].sf-act > .sf-icon[data-role="mpi.composer.send.ic"] {
		background: var(--accent);
		color: #ffffff;
	}
	.sf-overlay.sz-full[data-role="mpi.draft.sheet"] {
		padding: 6px;
	}
	.sf-overlay.sz-full[data-role="mpi.draft.sheet"] > .sf-ov-card > .sf-ov-body {
		padding: 10px 12px;
	}
	.sf-overlay.sz-full[data-role="mpi.draft.sheet"] .sf-editor[data-role="mpi.draft.editor"] {
		min-height: 220px;
		padding: 10px 12px;
		--sf-lh: 24px;
		font-size: 16px;
		line-height: 24px;
	}
	.sf-overlay.sz-full[data-role="mpi.draft.sheet"] .sf-button {
		min-height: 36px;
	}
	.sf-overlay.sz-full[data-role="mpi.draft.sheet"] .sf-button.sm.only-ic {
		width: 36px;
		min-width: 36px;
		height: 36px;
		padding: 0;
	}
}
`);

export const MPI_MOBILE_STYLESHEET = compactTspCss(`
[data-role="omp.autocomplete"][data-mark="mobile"] .sf-item {
	min-height: 36px;
	font-size: 13px;
}
.sf-overlay[data-role="omp.autocomplete"].ph-strip [data-role="mpi.ac.mhead"] {
	display: none;
}
[data-role="mpi.ac.mhead"] {
	width: 100%;
	align-items: center;
	padding: 6px 8px 6px 12px;
	box-shadow: inset 0 -1px 0 var(--l1);
}
[data-role="mpi.ac.mhead"] > .sf-button.sm.only-ic {
	width: 30px;
	min-width: 30px;
	height: 30px;
	border-radius: 8px;
	background: var(--fill-2);
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] > .sf-ov-card > .sf-ov-head .sf-button.sm {
	min-height: 36px;
	height: 36px;
	padding: 0 12px;
	border-radius: 9px;
	background: var(--fill-2);
	color: var(--t1);
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] > .sf-ov-card > .sf-ov-body {
	display: flex;
	flex-direction: column;
	padding: 12px;
	gap: 10px;
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] .sf-card[data-role="mpi.widget.card"] {
	border-radius: 12px;
	background: var(--fill-1);
	border-bottom: 0;
	box-shadow: inset 0 0 0 1px var(--l1);
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] .sf-card[data-role="mpi.widget.card"] > .sf-card-head {
	min-height: 40px;
	padding: 8px 14px;
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] .sf-card[data-role="mpi.widget.card"] > .sf-card-body {
	padding: 4px 14px 12px;
	gap: 6px;
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] [data-role="mpi.widget.line"] {
	font-size: 13px;
	line-height: 1.55;
}
.sf-overlay.sz-full[data-role="mpi.widget-drawer.sheet"] [data-role="mpi.widget.line"].sf-act {
	min-height: 34px;
}
[data-role="mpi.widget-drawer.sheet"] [data-role="mpi.widget-drawer.foot"] {
	width: 100%;
	align-items: center;
}
[data-role="mpi.widget-drawer.sheet"] [data-role="mpi.widget-drawer.foot"] > .sf-button {
	min-height: 36px;
	height: 36px;
	padding: 0 14px;
	border-radius: 9px;
	font-size: 13px;
}
[data-role="omp.composer.mode"] {
	cursor: pointer;
}
[data-role="mpi.composer.mode.close"] .ico {
	width: 10px;
	height: 10px;
	opacity: 0.7;
}
[data-role="omp.composer.mode"]:hover [data-role="mpi.composer.mode.close"] .ico {
	opacity: 1;
}
[data-role="omp.queue.item"] {
	cursor: pointer;
}
[data-role="omp.queue.item"]:hover {
	background: var(--fill-1);
	border-radius: 6px;
}
[data-role="mpi.bash.wait"] {
	width: 100%;
	align-items: center;
}
[data-role="mpi.widget.summary.label"],
[data-role="mpi.widget.headless.body"].sf-act,
[data-role="mpi.agents.color-badge"],
[data-role="mpi.agents.detail-dir"] {
	cursor: pointer;
}
[data-role="mpi.dock.widgets"] .sf-section > .sf-section-head > .sf-head {
	flex: 1 1 0;
	min-width: 0;
}
[data-role="mpi.widget.section.head"] {
	width: 100%;
	flex: 1 1 0;
	min-width: 0;
}
[data-role="mpi.widget.section.drawer"] {
	flex: none;
	margin-left: auto;
	color: var(--t3);
}
[data-role="mpi.tui.touchbar"] {
	width: 100%;
	align-items: center;
}
[data-role="mpi.tui.touchbar"] > .sf-button {
	min-height: 36px;
	height: 36px;
	min-width: 40px;
	border-radius: 9px;
	font-size: 13px;
}
[data-role="mpi.home.updates"] {
	width: min(100%, 382px);
	box-sizing: border-box;
	flex: none;
	border-top: 1px solid var(--l1);
	padding-top: 8px;
}
[data-role="mpi.home.updates"] .sf-card-head .sf-card-meta { flex: none; margin-right: auto; }
[data-role="mpi.home.updates"].bare .sf-card-head .sf-card-ic { color: var(--accent); }
[data-role="mpi.home.updates"].bare > .sf-card-body { padding: 4px 0 0 !important; }
[data-role="mpi.home.updates"] .sf-text {
	font: 12px/1.55 var(--mono);
	color: var(--t2);
	padding-left: 24px;
	overflow-wrap: anywhere;
	position: relative;
}
[data-role="mpi.home.updates"] .sf-text::before {
	content: "";
	position: absolute;
	left: 6px;
	top: 0.65em;
	width: 4px;
	height: 4px;
	border-radius: 50%;
	background: var(--t3);
}
[data-role="mpi.home.updates"] .sf-button.quiet {
	flex-direction: row-reverse;
	padding-inline: 4px;
	font: 11.5px var(--mono);
	color: var(--accent);
}
@media (max-width: 400px) {
	[data-role="mpi.home.updates"] .sf-card-head { flex-wrap: wrap; }
	[data-role="mpi.home.updates"] .sf-card-end { order: 1; flex-basis: 100%; padding-left: 20px; }
}
@media (max-height: 540px) {
	[data-role="mpi.home.launcher"]:has(> [data-role="mpi.home.updates"]) { gap: 5px !important; padding-bottom: 8px; }
}
[data-role="mpi.home.launcher"] > [data-role="mpi.home.summary.btn"] {
	align-self: center !important;
	margin-inline: auto;
	max-width: calc(100% - 24px);
	color: var(--t2);
	font-size: 12px;
	min-height: 30px;
	border-radius: 8px;
}
.sf-button.sm.only-ic[data-role="mpi.agents.row-open"] { display: none !important; }
@media (max-width: 849px) {
	.sf-button.sm.only-ic[data-role="mpi.agents.row-open"] { display: inline-flex !important; }
	[data-role="mpi.home.agents"] { padding-inline: 12px; }
	[data-role="mpi.agents.masthead-meta"], [data-role="mpi.agents.footer"] { display: none !important; }
	[data-role="mpi.home.roster-col"] { box-shadow: inset 0 -1px var(--l2); }
	[data-role="mpi.agents.roster-head"] { padding: 8px 12px; }
	[data-role="mpi.home.detail-pane"] { padding: 10px 12px; }
	[data-role="mpi.agents.detail-title"] { flex-basis: 100%; font-size: 14px; }
	[data-id="mpi.home.detail.open"] { margin-left: auto; }
	[data-role="mpi.agents.meter-label"] { width: 38px; }
}
.sf-button.sm.only-ic[data-role="mpi.agents.row-open"] {
	flex: none;
	width: 30px;
	min-width: 30px;
	height: 28px;
	padding: 0;
	border-radius: 7px;
	color: var(--t2);
}
[data-role="mpi.agents.detail-meta"] {
	opacity: 0.85;
}
.sf-button.sm[data-role="omp.welcome.tip-text"] {
	align-self: auto !important;
	margin-top: 6px;
	max-width: 100%;
	min-width: 0;
}
.sf-button.sm[data-role="omp.welcome.tip-text"] > .sf-btn-label {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
@media (max-width: 600px) {
	.sf-card[data-role="omp.welcome"]:last-child > .sf-card-body {
		justify-content: center;
		min-height: max(0px, calc(var(--tv-h, 100vh) - var(--tv-dock-h, 160px) - 260px));
	}
	.sf-card[data-role="omp.welcome"]:has(.sf-slot.open) > .sf-card-body {
		justify-content: flex-start;
		min-height: 0;
	}
	.sf-button.sm[data-role="mpi.bash.cancel"] {
		min-height: 28px;
		height: 28px;
		padding: 0 10px;
		border-radius: 7px;
		background: var(--fill-2);
	}
	.sf-button.sm[data-role="omp.welcome.tip-text"] {
		min-height: 32px;
		height: 32px;
		padding: 0 10px;
		border-radius: 8px;
		background: var(--fill-1);
	}
	[data-role="omp.composer.mode"] {
		min-height: 28px;
		padding: 3px 10px;
	}
	[data-role="omp.queue.item"] {
		min-height: 30px;
		padding: 4px 6px;
	}
	.sf-button.sm.only-ic[data-role="mpi.widget.section.drawer"] {
		width: 28px;
		min-width: 28px;
		height: 28px;
		padding: 0;
		border-radius: 7px;
	}
	.sf-overlay[data-role="mpi.tui.overlay"] > .sf-ov-card > .sf-ov-head .sf-button.sm,
	.sf-overlay[data-role="mpi.tui.overlay.full"] > .sf-ov-card > .sf-ov-head .sf-button.sm {
		min-height: 34px;
		height: 34px;
		padding: 0 12px;
		border-radius: 9px;
		background: var(--fill-2);
		color: var(--t1);
	}
	[data-role="mpi.home.launcher"] > [data-role="mpi.home.workdir"] {
		min-height: 34px;
		height: 34px;
		padding: 0 12px;
		margin-bottom: 6px;
		border-radius: 10px;
	}
	[data-role="mpi.home.summary.btn"],
	[data-role="mpi.home.updates.btn"] {
		min-height: 32px;
		height: 32px;
		padding: 0 12px;
	}
	.sf-button.sm.only-ic[data-role="mpi.agents.row-open"] {
		width: 34px;
		min-width: 34px;
		height: 32px;
		padding: 0;
		border-radius: 8px;
		background: var(--fill-2);
		color: var(--t1);
	}
	.sf-badge.sf-act[data-id="mpi.home.agents.badge"],
	.sf-badge.sf-act[data-role="mpi.agents.color-badge"],
	.sf-badge.sf-act[data-id="mpi.home.detail.status"] {
		min-height: 26px;
		padding: 0 9px;
		display: inline-flex;
		align-items: center;
		border-radius: 8px;
	}
	[data-role="mpi.agents.detail-dir"] {
		min-height: 30px;
		padding: 4px 8px;
		border-radius: 7px;
		background: var(--fill-1);
	}
}
[data-role="omp.status"][data-mark="mobile"] {
	align-self: center;
	width: calc(100% - 24px);
	max-width: var(--rd-composer, 736px);
	min-width: 0;
	min-height: 28px;
	margin: 0 auto 6px;
	padding: 0 2px;
	gap: 4px !important;
	align-items: center;
	font: 12px/1.2 var(--sans);
	color: var(--t3);
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="omp.status.path"],
[data-role="omp.status"][data-mark="mobile"] > [data-role="omp.status.git"],
[data-role="omp.status"][data-mark="mobile"] > [data-role="mpi.status.preview"] {
	min-width: 0;
	height: 26px;
	padding: 0 6px;
	border-radius: 7px;
	gap: 4px !important;
	color: var(--t3);
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="omp.status.path"] {
	flex: 0 1 auto;
	max-width: 44%;
	cursor: pointer;
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="omp.status.git"] {
	flex: 0 1 auto;
	max-width: 34%;
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="mpi.status.preview"] {
	flex: 1 1 0;
	cursor: pointer;
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="mpi.status.preview"][data-mark="inline"] {
	flex: 0 1 auto;
}
[data-role="omp.status"][data-mark="mobile"] > :is([data-role="omp.status.path"], [data-role="omp.status.git"], [data-role="mpi.status.preview"]).sf-act {
	cursor: pointer;
}
[data-role="omp.status"][data-mark="mobile"] > :is([data-role="omp.status.path"], [data-role="omp.status.git"], [data-role="mpi.status.preview"]).sf-act:hover {
	background: var(--fill-1);
	color: var(--t1);
}
[data-role="omp.status"][data-mark="mobile"] > :is([data-role="omp.status.path"], [data-role="omp.status.git"], [data-role="mpi.status.preview"]).sf-act:active {
	background: var(--fill-2);
}
[data-role="omp.status"][data-mark="mobile"] > :is([data-role="omp.status.path"], [data-role="omp.status.git"], [data-role="mpi.status.preview"]) > .sf-text {
	min-width: 0;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}
[data-role="omp.status"][data-mark="mobile"] [data-role="mpi.status.ic"] {
	flex: none;
	width: 12px;
	height: 12px;
	color: var(--t4);
}
[data-role="omp.status"][data-mark="mobile"] [data-role="mpi.status.ic"] .ico {
	width: 12px;
	height: 12px;
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="mpi.status.more"] {
	flex: none;
	margin-left: auto;
	height: 24px;
	min-height: 24px;
	padding: 0 8px;
	border-radius: 999px;
	background: var(--fill-2);
	color: var(--t2);
	font: 500 11.5px/1 var(--sans);
	font-variant-numeric: tabular-nums;
	gap: 3px !important;
	cursor: pointer;
}
[data-role="omp.status"][data-mark="mobile"] > [data-role="mpi.status.more"]:hover {
	background: var(--fill-3);
	color: var(--t1);
}
[data-role="omp.status"][data-mark="mobile"] [data-role="mpi.status.more.ic"] {
	flex: none;
	width: 11px;
	height: 11px;
	color: var(--t3);
}
[data-role="omp.status"][data-mark="mobile"] [data-role="mpi.status.more.ic"] .ico {
	width: 11px;
	height: 11px;
}
.sf-overlay.at-side.side-bottom[data-role="mpi.status.sheet"] > .sf-ov-card {
	flex-basis: auto;
	max-height: 75%;
	background-color: var(--bg-3);
}
.sf-overlay[data-role="mpi.status.sheet"] > .sf-ov-card > .sf-ov-head .sf-button.sm {
	min-height: 32px;
	height: 32px;
	padding: 0 10px;
	border-radius: 8px;
	background: var(--fill-2);
	color: var(--t1);
}
.sf-overlay[data-role="mpi.status.sheet"] > .sf-ov-card > .sf-ov-body {
	display: flex;
	flex-direction: column;
	padding: 10px 14px 16px;
	gap: 10px;
}
[data-role="mpi.status.sheet.card"] {
	border-radius: 12px;
	background: var(--fill-1);
	box-shadow: inset 0 0 0 1px var(--l1);
	overflow: hidden;
}
[data-role="mpi.status.sheet.row"],
[data-role="mpi.status.sheet.ext-row"] {
	width: 100%;
	padding: 10px 12px;
	box-sizing: border-box;
}
[data-role="mpi.status.sheet.row"]:not(:last-child),
[data-role="mpi.status.sheet.ext-row"]:not(:last-child) {
	box-shadow: inset 0 -1px 0 var(--l1);
}
[data-role="mpi.status.sheet.ic"] {
	flex: none;
	width: 14px;
	height: 14px;
	margin-top: 2px;
	color: var(--t3);
}
[data-role="mpi.status.sheet.ic"] .ico {
	width: 14px;
	height: 14px;
}
[data-role="mpi.status.sheet.col"] {
	flex: 1 1 0;
	min-width: 0;
}
[data-role="mpi.status.sheet.label"] {
	font: 500 11px/1.25 var(--sans);
	color: var(--t3);
}
[data-role="mpi.status.sheet.value"] {
	font: 400 12.5px/1.45 var(--sans);
	color: var(--t1);
	overflow-wrap: anywhere;
}
[data-role="mpi.status.sheet.ext-value"] {
	font: 400 12px/1.45 var(--tv-font, var(--mono));
	font-variant-numeric: tabular-nums;
	color: var(--t1);
	overflow-wrap: anywhere;
}
.sf-button.sm[data-role="mpi.status.sheet.switch"] {
	flex: none;
	min-height: 30px;
	height: 30px;
	padding: 0 10px;
	border-radius: 8px;
	background: var(--fill-2);
	color: var(--t1);
}
.sf-work[data-role^="omp.notice."]:not(.sf-folded) { margin-top: calc(16px - var(--sf-work-gap)) !important; }
[data-role^="omp.notice."] + .sf-work[data-role^="omp.notice."]:not(.sf-folded) { margin-top: calc(8px - var(--sf-work-gap)) !important; }
[data-role^="omp.notice."].bare > .sf-card-head {
	justify-content: flex-start;
	min-height: 24px !important;
}
[data-role^="omp.notice."].bare > .sf-card-head > .sf-head {
	flex: 0 1 auto;
	white-space: normal;
	overflow-wrap: anywhere;
	font-weight: 500;
}
[data-role^="omp.notice."].bare > .sf-card-head > .sf-card-meta {
	flex: none;
	order: 1;
}
[data-role^="omp.notice."].bare:not(.collapsed) > .sf-card-head > .sf-card-meta { display: none; }
@media (max-width: 600px) {
	[data-role^="omp.notice."].bare > .sf-card-head { min-height: 36px !important; }
}
[data-role^="omp.notice."].bare > .sf-card-body {
	padding: 4px 0 0 24px !important;
	overflow-wrap: anywhere;
}
[data-role="omp.notice.warning"] :is(.sf-card-ic, .sf-head, .sf-icon) { color: var(--warn-ink, var(--warn)) !important; }
[data-role="omp.notice.error"] :is(.sf-card-ic, .sf-head, .sf-icon) { color: var(--bad) !important; }
[data-role="mpi.custom-message"] {
	position: relative;
	flex: none;
}
.sf-work:not(.sf-folded):is([data-role="mpi.custom-message"], [data-role="mpi.custom-entry"], .sf-card[data-chat-part="note"]),
.sf-work:not(.sf-folded):is([data-role="mpi.custom-message"], [data-role="mpi.custom-entry"], .sf-card[data-chat-part="note"]) + .sf-work:not(.sf-folded) {
	margin-top: calc(10px - var(--sf-work-gap));
}
:is([data-role="mpi.custom-message"], [data-role="mpi.custom-entry"]) > .sf-card:not(.nohead, .inset) > .sf-card-body,
.sf-card[data-chat-part="note"]:not(.nohead, .inset) > .sf-card-body {
	padding-top: 4px;
}
`);
