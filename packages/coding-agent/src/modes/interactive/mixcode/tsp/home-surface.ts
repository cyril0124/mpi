/**
 * TSP `screen` over `inline` projector for MixCode Home Launcher & Agents Board.
 *
 * - Launcher uses a regular screen so the chat intro cannot fade out the editor on tab changes.
 * - Agents (`mode: "agents"`) opens as a full-pane `screen` (`chat: false, inline: false`)
 *   aligned 1-to-1 with MixCode TUI's Agents Board (`home-view.ts`): masthead with
 *   `← Home` and `AGENTS (N)` badge, rounded board frame, 5-state grouped roster with
 *   native spinners and recency chips, global stacked Board meter, selected agent Usage
 *   meter + metadata + structured Recent conversation preview (user blocks, collapsed
 *   tool summaries, Markdown replies), and bottom key legend.
 */

import {
	type EditorComponent,
	stripTerminalSequences,
	type TspEvent,
	type TspNode,
	type TspRenderContext,
} from "@earendil-works/pi-tui";
import {
	HOME_BOARD_GROUPS,
	type HomeBoardGroup,
	homeBoardGroup,
	visibleRosterIndices,
} from "../../../../core/mixcode/home/home-state.ts";
import { isWorkingStatus } from "../../../../core/mixcode/multi-tab/types.ts";
import { keyDisplayText } from "../../components/keybinding-hints.ts";
import {
	HERO_LOGO_LINES,
	type HomeLauncherModel,
	PACKAGE_UPDATE_COMMAND,
} from "../../components/mixcode/home/home-launcher-view.ts";
import {
	formatContextUsage,
	formatElapsed,
	formatRelativeAge,
	formatToolCallPreview,
	HOME_BOARD_GROUP_META,
	type HomeCard,
	previewRows,
	singleLinePreview,
} from "../../components/mixcode/home/home-model.ts";
import type { HomeAction, HomeAgentEntry, HomeViewModel } from "../../components/mixcode/home/home-view.ts";
import { shortModelName } from "../../components/mixcode/input-dock/input-meta.ts";
import { compactWorkdir } from "../../components/mixcode/layout-text.ts";
import type { TabBarModel } from "../../components/mixcode/multi-tab/tab-bar.ts";
import {
	buildComposerSection,
	buildTabBar,
	type DockEventHandlers,
	type TabPreviewReader,
	type TspAutocompleteSelectMode,
	TspDockProjector,
} from "./dock-projector.ts";
import { estimateTspViewportPx, TSP_MOBILE_MAX_PX } from "./overlay-projector.ts";
import { resolveComposerModelIcon } from "./provider-icons.ts";
import { resolveModelStringIcon } from "./ui-icons.ts";

const TSP_HOME_ROSTER_ID = "mpi.home.roster";
const KEEP_ALIVE_SWITCH_PREFIX = "mpi.home.detail.keep-alive.";
export const TSP_HOME_EDITOR_ID = "mpi.home.editor";

const MAX_PREVIEW_ROWS = 10;
const MAX_USER_PREVIEW_CHARS = 500;
const MAX_ASSISTANT_PREVIEW_CHARS = 900;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface HomeSurfaceInput {
	readonly mode: "launcher" | "agents";
	readonly version: string;
	readonly workdir: string;
	readonly launcher?: HomeLauncherModel;
	readonly tabBarModel?: TabBarModel;
	readonly getTabPreview?: TabPreviewReader;
	readonly viewModel?: HomeViewModel;
	readonly editor?: EditorComponent;
	readonly composerFocused: boolean;
	readonly context: TspRenderContext;
}

export interface HomeSurfaceProjection {
	readonly main: readonly TspNode[];
	readonly dock: readonly TspNode[];
	readonly tabBarNode?: TspNode;
	readonly caretOverlay?: TspNode;
	readonly focusId: string | null;
	readonly selectedRowId?: string;
}

export interface HomeSurfaceEventHandlers {
	readonly onSelectTab: (tabId: string) => void;
	readonly onSetTabKeepAlive?: (tabId: string, enabled: boolean) => void;
	readonly onOpenTabJump?: (options?: { focusHidden?: boolean }) => void;
	readonly onSelectAgent: (index: number) => void;
	readonly onAttachAgent: (index: number) => void;
	readonly onAction: (action: HomeAction) => void;
	readonly onLauncherAction?: (action: "agents" | "resume" | "new-session") => void;
	readonly onToggleNonIdle?: () => void;
	readonly onJumpToEdge?: (edge: "start" | "end") => void;
	readonly onSubmitPrompt: (text: string) => void;
	readonly onSelectAutocomplete?: (index: number, mode?: TspAutocompleteSelectMode) => void;
	readonly onDismissAutocomplete?: () => void;
	readonly onOpenModelPicker?: () => void;
	readonly onOpenWorkdirPicker?: () => void;
	readonly onOpenThinkingPicker?: () => void;
	readonly onOpenDraftEditor?: () => void;
	readonly onPackageUpdates?: (packages: readonly string[]) => void;
	readonly onCycleAgentColor?: (tabId: string) => void;
	readonly onCopyText?: (text: string, label: string) => void;
}

function groupTone(group: HomeBoardGroup): string {
	switch (group) {
		case "needs-you":
			return "warning";
		case "working":
			return "accent";
		case "completed":
			return "success";
		case "failed":
			return "error";
		case "idle":
			return "muted";
	}
}

function formatAgentRowMeta(card: HomeCard, group: HomeBoardGroup, now: number): string {
	if (card.waiting) return "input";
	if (card.status === "loading") return card.loadingPhase ?? "loading";
	if (isWorkingStatus(card.status)) {
		const elapsed = formatElapsed(card.workingStartedAt, now);
		return elapsed ? `${card.status} ${elapsed}` : card.status;
	}
	if (group === "failed") return "error";
	const age = formatRelativeAge(card.lastWorkedAt, now);
	if (age) return age;
	return group === "completed" ? "done" : "idle";
}

function formatPeekStatus(card: HomeCard, group: HomeBoardGroup, now: number): string {
	const meta = HOME_BOARD_GROUP_META[group];
	const detail =
		card.status === "loading" && !card.waiting
			? (card.loadingPhase ?? "loading")
			: isWorkingStatus(card.status)
				? formatElapsed(card.workingStartedAt, now)
				: formatRelativeAge(card.lastWorkedAt, now);
	return detail ? `${meta.glyph} ${meta.label} · ${detail}` : `${meta.glyph} ${meta.label}`;
}

function clipPreviewText(text: string, limit: number): string {
	const cleaned = stripTerminalSequences(text).trim();
	const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(cleaned), (s) => s.segment);
	if (graphemes.length <= limit) return cleaned;
	return `${graphemes.slice(0, Math.max(0, limit - 1)).join("")}…`;
}

function buildBoardMeterNode(viewModel: HomeViewModel): TspNode {
	const counts: Record<HomeBoardGroup, number> = {
		"needs-you": 0,
		working: 0,
		completed: 0,
		failed: 0,
		idle: 0,
	};
	for (const entry of viewModel.agents) {
		counts[homeBoardGroup(entry.card)] += 1;
	}
	const total = Math.max(1, viewModel.agents.length);
	const parts: Array<{ value: number; token: string; label: string }> = [];
	for (const group of HOME_BOARD_GROUPS) {
		const count = counts[group];
		if (count > 0) {
			parts.push({
				value: count / total,
				token: groupTone(group),
				label: `${HOME_BOARD_GROUP_META[group].label}: ${count}`,
			});
		}
	}

	return {
		id: "mpi.home.board.meter",
		k: "row",
		p: { role: "mpi.agents.meter-row", gap: "sm" },
		c: [
			{
				id: "mpi.home.board.meter.lbl",
				k: "text",
				p: { text: "Board", role: "mpi.agents.meter-label", wrap: "none" },
			},
			{
				id: "mpi.home.board.meter.bar",
				k: "meter",
				p: {
					style: "bar",
					size: "md",
					parts,
					total: `${viewModel.agents.length} total`,
					grow: 1,
				},
			},
		],
	};
}

function groupIcon(group: HomeBoardGroup): string {
	switch (group) {
		case "needs-you":
			return "bell";
		case "working":
			return "activity";
		case "completed":
			return "check";
		case "failed":
			return "x-circle";
		case "idle":
			return "clock";
	}
}

function buildAgentStatusGlyph(nodeId: string, card: HomeCard, group: HomeBoardGroup): TspNode {
	if (card.status === "loading") {
		return { id: `${nodeId}.sp`, k: "spinner", p: { style: "orbit", tone: "muted", aria: "Loading" } };
	}
	if (!card.waiting && isWorkingStatus(card.status)) {
		return {
			id: `${nodeId}.sp`,
			k: "spinner",
			p: { style: "orbit", tone: "pending", aria: card.status === "thinking" ? "Thinking" : "Running" },
		};
	}
	return {
		id: `${nodeId}.gl`,
		k: "icon",
		p: {
			name: groupIcon(group),
			tone: groupTone(group),
			role: "mpi.agents.row-glyph",
		},
	};
}

function buildGroupedRosterNodes(
	viewModel: HomeViewModel,
	visibleIndices: readonly number[],
	selectedRosterIdx: number,
	now: number,
): TspNode[] {
	if (visibleIndices.length === 0) {
		return [
			{
				id: "mpi.home.roster.empty",
				k: "empty",
				p: {
					title: viewModel.agents.length === 0 ? "No agent sessions" : "No non-idle agents",
					text: viewModel.nonIdleOnly ? "Press Ctrl+F to show idle agents" : "Click + New session to start",
				},
			},
		];
	}

	const buckets = new Map<HomeBoardGroup, number[]>();
	for (const rosterIdx of visibleIndices) {
		const group = homeBoardGroup(viewModel.agents[rosterIdx]!.card);
		const list = buckets.get(group);
		if (list) list.push(rosterIdx);
		else buckets.set(group, [rosterIdx]);
	}

	const out: TspNode[] = [];
	for (const group of HOME_BOARD_GROUPS) {
		const indices = buckets.get(group);
		if (!indices || indices.length === 0) continue;
		const meta = HOME_BOARD_GROUP_META[group];
		const tone = groupTone(group);
		out.push({
			id: `mpi.home.grp.${group}`,
			k: "row",
			p: { role: "mpi.agents.group", gap: "xs" },
			c: [
				{
					id: `mpi.home.grp.${group}.ic`,
					k: "icon",
					p: { name: groupIcon(group), tone },
				},
				{
					id: `mpi.home.grp.${group}.t`,
					k: "text",
					p: { text: meta.label.toUpperCase(), tone, wrap: "none" },
				},
				{
					id: `mpi.home.grp.${group}.n`,
					k: "text",
					p: { text: String(indices.length), tone: "muted", role: "mpi.agents.group-count", wrap: "none" },
				},
			],
		});

		for (const rosterIdx of indices) {
			const entry = viewModel.agents[rosterIdx]!;
			const card = entry.card;
			const isSelected = rosterIdx === selectedRosterIdx;
			const rowId = `agent.${rosterIdx}`;
			const metaText = formatAgentRowMeta(card, group, now);
			const rowModelIcon = resolveModelStringIcon(card.model);
			out.push({
				id: rowId,
				k: "row",
				p: {
					role: isSelected ? "mpi.agents.row.selected" : "mpi.agents.row",
					...(card.color ? { mark: `tab-color-${card.color}` } : {}),
					gap: "sm",
					actions: {
						click: isSelected ? `attach-agent:${rosterIdx}` : `select-agent:${rosterIdx}`,
						dblclick: `attach-agent:${rosterIdx}`,
					},
					title: `${card.title}${card.model ? ` · ${card.model}` : ""}`,
				},
				c: [
					buildAgentStatusGlyph(rowId, card, group),
					{
						id: `${rowId}.title`,
						k: "text",
						p: {
							text: singleLinePreview(card.title),
							role: "mpi.agents.row-title",
							wrap: "none",
						},
					},
					...(card.keepAlive
						? [{ id: `${rowId}.keep-alive`, k: "badge", p: { text: "Keep alive", tone: "accent" } }]
						: []),
					...(rowModelIcon
						? [
								{
									id: `${rowId}.prov`,
									k: "icon",
									p: { name: rowModelIcon, role: "mpi.agents.row-provider" },
								},
							]
						: []),
					{
						id: `${rowId}.meta`,
						k: "text",
						p: {
							text: metaText,
							tone: group === "idle" ? "muted" : tone,
							role: "mpi.agents.row-meta",
							wrap: "none",
						},
					},
					{
						id: `${rowId}.open`,
						k: "button",
						p: {
							icon: "arrow-right",
							size: "sm",
							variant: "quiet",
							role: "mpi.agents.row-open",
							aria: `Open ${singleLinePreview(card.title)}`,
							title: "Attach to this agent",
							actions: { click: `attach-agent:${rosterIdx}` },
						},
					},
				],
			});
		}
	}
	return out;
}

function buildConversationTailNodes(entry: HomeAgentEntry, now: number): TspNode[] {
	const rows = previewRows(entry.messages, MAX_PREVIEW_ROWS);
	if (rows.length === 0) {
		const recency = isWorkingStatus(entry.card.status)
			? `running ${formatElapsed(entry.card.workingStartedAt, now)}`
			: formatRelativeAge(entry.card.lastWorkedAt, now);
		return [
			{
				id: "mpi.home.detail.empty-msg",
				k: "text",
				p: {
					text: recency ? `No messages yet (${recency})` : "No messages yet",
					tone: "muted",
				},
			},
		];
	}

	let lastUserIdx = -1;
	for (let i = rows.length - 1; i >= 0; i--) {
		if (rows[i]!.role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	const latestStart = Math.max(0, lastUserIdx);

	return rows.map((row, idx): TspNode => {
		const isLatest = idx >= latestStart;
		const msgId = `mpi.home.detail.m.${idx}`;
		if (row.role === "user") {
			return {
				id: msgId,
				k: "col",
				p: { role: isLatest ? "mpi.agents.msg.user" : "mpi.agents.msg.user.dim" },
				c: [
					{
						id: `${msgId}.t`,
						k: "text",
						p: { text: clipPreviewText(row.text, MAX_USER_PREVIEW_CHARS) },
					},
				],
			};
		}
		if (row.role === "tools") {
			return {
				id: msgId,
				k: "row",
				p: { role: "mpi.agents.msg.tools", gap: "xs", align: "center" },
				c: [
					{ id: `${msgId}.ic`, k: "icon", p: { name: "wrench", tone: "muted" } },
					{
						id: `${msgId}.t`,
						k: "text",
						p: {
							text: formatToolCallPreview(row.count, 96, row.names),
							tone: "muted",
							wrap: "none",
						},
					},
				],
			};
		}
		return {
			id: msgId,
			k: "col",
			p: { role: isLatest ? "mpi.agents.msg.assistant" : "mpi.agents.msg.assistant.dim" },
			c: [
				{
					id: `${msgId}.md`,
					k: "md",
					p: { text: clipPreviewText(row.text, MAX_ASSISTANT_PREVIEW_CHARS) },
				},
			],
		};
	});
}

function buildPeekPaneNodes(
	viewModel: HomeViewModel,
	selectedEntry: HomeAgentEntry | undefined,
	selectedRosterIdx: number,
	now: number,
): TspNode[] {
	const nodes: TspNode[] = [];

	// Top Board distribution bar across all 5 states (matches TUI `renderBoardMeter`).
	if (viewModel.agents.length > 0) {
		nodes.push(buildBoardMeterNode(viewModel));
		nodes.push({ id: "mpi.home.board.sep", k: "rule", p: {} });
	}

	if (!selectedEntry) {
		nodes.push({
			id: "mpi.home.detail.empty",
			k: "empty",
			p: { title: "No agent selected", text: "Pick an agent or start a new session" },
		});
		return nodes;
	}

	const card = selectedEntry.card;
	const group = homeBoardGroup(card);
	const tone = groupTone(group);

	// Title + optional tab color pill + status pill + Open action button.
	nodes.push({
		id: "mpi.home.detail.title-row",
		k: "row",
		p: { role: "mpi.agents.detail-head", gap: "sm", wrap: true },
		c: [
			{
				id: "mpi.home.detail.title",
				k: "text",
				p: { text: singleLinePreview(card.title), role: "mpi.agents.detail-title", wrap: "none" },
			},
			...(card.color
				? [
						{
							id: "mpi.home.detail.color",
							k: "badge",
							p: {
								text: card.color,
								role: "mpi.agents.color-badge",
								mark: `tab-color-${card.color}`,
								title: `Tab color: ${card.color} (tap to cycle)`,
								actions: { click: `cycle-agent-color:${card.id}` },
							},
						} satisfies TspNode,
					]
				: []),
			{
				id: "mpi.home.detail.status",
				k: "badge",
				p: {
					text: formatPeekStatus(card, group, now),
					tone,
					title: "Attach to this agent (Enter / →)",
					actions: { click: `attach-agent:${selectedRosterIdx}` },
				},
			},
			{
				id: "mpi.home.detail.open",
				k: "button",
				p: {
					icon: "arrow-right",
					text: "Open",
					size: "sm",
					role: "omp.btn",
					title: "Attach to this agent (Enter / →)",
					actions: { click: `attach-agent:${selectedRosterIdx}` },
				},
			},
		],
	});

	nodes.push({
		id: `${KEEP_ALIVE_SWITCH_PREFIX}${card.id}`,
		k: "switch",
		p: { label: "Keep alive", on: card.keepAlive === true, disabled: card.placeholder === true },
	});

	// Context Usage bar (matches TUI `renderUsageMeter`).
	if (card.contextWindow > 0) {
		const used = card.tokens ?? 0;
		const ratio = Math.max(0, Math.min(1, used / card.contextWindow));
		const pct = card.tokens !== null ? Math.round(ratio * 100) : undefined;
		const summary =
			pct !== undefined
				? `${formatContextUsage(card.tokens, card.contextWindow)} (${pct}%)`
				: formatContextUsage(card.tokens, card.contextWindow);
		nodes.push({
			id: "mpi.home.detail.usage",
			k: "row",
			p: { role: "mpi.agents.meter-row", gap: "sm" },
			c: [
				{
					id: "mpi.home.detail.usage.lbl",
					k: "text",
					p: { text: "Usage", tone: "muted", role: "mpi.agents.meter-label", wrap: "none" },
				},
				{
					id: "mpi.home.detail.usage.bar",
					k: "meter",
					p: {
						style: "bar",
						size: "sm",
						value: ratio,
						total: summary,
						thresholds: { warn: 0.85, bad: 0.95 },
						tone:
							pct !== undefined && pct >= 95
								? "error"
								: pct !== undefined && pct >= 85
									? "warning"
									: tone === "muted"
										? "accent"
										: tone,
						grow: 1,
					},
				},
			],
		});
	}

	// Metadata row (`model · workdir`) with provider & folder icons.
	const hasCardModel = Boolean(card.model && card.model !== "unknown" && card.model !== "unknown/unknown");
	const detailMetaChildren: TspNode[] = [];
	if (hasCardModel) {
		const modelText = singleLinePreview(card.model!);
		const modelIcon = resolveModelStringIcon(card.model) ?? "sparkle";
		detailMetaChildren.push({
			id: "mpi.home.detail.meta.model",
			k: "row",
			p: { gap: "xs", align: "center", title: modelText },
			c: [
				{ id: "mpi.home.detail.meta.model.ic", k: "icon", p: { name: modelIcon } },
				{ id: "mpi.home.detail.meta.model.t", k: "text", p: { text: modelText, tone: "muted", wrap: "none" } },
			],
		});
	}
	if (card.workdir) {
		const dirText = compactWorkdir(singleLinePreview(card.workdir), 56);
		detailMetaChildren.push({
			id: "mpi.home.detail.meta.dir",
			k: "row",
			p: {
				role: "mpi.agents.detail-dir",
				gap: "xs",
				align: "center",
				title: `Copy path: ${card.workdir}`,
				actions: { click: "copy-agent-workdir" },
			},
			c: [
				{ id: "mpi.home.detail.meta.dir.ic", k: "icon", p: { name: "folder", tone: "muted" } },
				{ id: "mpi.home.detail.meta.dir.t", k: "text", p: { text: dirText, tone: "muted", wrap: "none" } },
				{ id: "mpi.home.detail.meta.dir.cp", k: "icon", p: { name: "copy", tone: "muted" } },
			],
		});
	}
	if (detailMetaChildren.length > 0) {
		nodes.push({
			id: "mpi.home.detail.meta",
			k: "row",
			p: {
				role: "mpi.agents.detail-meta",
				gap: "md",
				align: "center",
				wrap: true,
			},
			c: detailMetaChildren,
		});
	}

	// `Recent` section rule + scrollable structured conversation preview (anchored at latest turn).
	nodes.push({ id: "mpi.home.detail.recent-rule", k: "rule", p: { icon: "history", label: "Recent" } });
	nodes.push({
		id: `mpi.home.detail.tail.${card.id}`,
		k: "scroll",
		p: { role: "mpi.agents.detail-tail", gap: "sm", stick: "end", variant: "bar", bar: "auto", grow: 1 },
		c: buildConversationTailNodes(selectedEntry, now),
	});

	return nodes;
}

function buildLauncher(input: HomeSurfaceInput, tabBar: ReturnType<typeof buildTabBar>): HomeSurfaceProjection {
	const { context, launcher, editor, composerFocused } = input;
	const count = launcher?.agentCount ?? input.tabBarModel?.tabs.length ?? 0;
	const workdir = launcher?.workdir ?? input.workdir;
	const model = launcher?.model;
	const hasModel = !!model && model !== "-" && model !== "unknown/unknown";
	const compact = context.cols < 55;
	const roomy = !compact && context.rows >= 24;
	const items: TspNode[] = [];
	if (context.rows >= 17) {
		items.push({
			id: "mpi.home.title",
			k: "text",
			p: {
				role: "mpi.home.brand",
				text: roomy ? HERO_LOGO_LINES.join("\n") : "MixCode",
				mark: roomy ? "logo" : "compact",
				aria: "MixCode",
			},
		});
		items.push({
			id: "mpi.home.version",
			k: "text",
			p: {
				role: "mpi.home.version",
				text: roomy ? `MixCode / HOME   ·   v${input.version}` : `HOME   ·   v${input.version}`,
			},
		});
	}
	items.push({
		id: "mpi.home.workdir",
		k: "button",
		p: {
			role: "mpi.home.workdir",
			icon: "folder",
			text: compactWorkdir(singleLinePreview(workdir), Math.max(12, Math.min(64, context.cols - 12))),
			title: `Change working directory: ${workdir}`,
			size: "sm",
			actions: { click: "open-workdir" },
		},
	});
	const launcherModelRef = (() => {
		if (!hasModel || !model) return undefined;
		const slash = model.indexOf("/");
		return slash > 0 ? { provider: model.slice(0, slash), id: model.slice(slash + 1) } : { provider: "", id: model };
	})();
	const composer = editor
		? buildComposerSection({
				editor,
				editorNodeId: TSP_HOME_EDITOR_ID,
				modelLabel: hasModel ? shortModelName(model) : "Choose model",
				modelProvider: launcherModelRef?.provider || undefined,
				modelIcon: resolveComposerModelIcon(launcherModelRef),
				thinkingLevel: hasModel ? launcher?.thinking.toLowerCase() : undefined,
				composerFocused,
				placeholderFallback: "Ask anything...   @ files   / commands",
				context,
			})
		: undefined;
	if (composer) {
		items.push(composer.node);
		if (composer.barNode) items.push(composer.barNode);
	}
	items.push({
		id: "mpi.home.hero.actions",
		k: "row",
		p: { role: "mpi.home.actions", gap: "sm", wrap: true },
		c: [
			{
				id: "mpi.home.btn.agents",
				k: "button",
				p: {
					icon: "users",
					text: `Agents (${count})`,
					size: "sm",
					disabled: !count,
					actions: { click: "launcher-agents" },
				},
			},
			{
				id: "mpi.home.btn.resume",
				k: "button",
				p: { icon: "history", text: "Resume", size: "sm", actions: { click: "launcher-resume" } },
			},
			{
				id: "mpi.home.btn.new",
				k: "button",
				p: {
					icon: "plus",
					text: compact ? "New" : "New session",
					size: "sm",
					actions: { click: "launcher-new-session" },
				},
			},
		],
	});
	const mobile = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
	const details: string[] = [];
	if (launcher?.workingCount) details.push(`${launcher.workingCount} working`);
	if (launcher?.waitingCount) details.push(`${launcher.waitingCount} waiting for input`);
	if (launcher?.loadingCount) details.push(`${launcher.loadingCount} loading`);
	if (context.rows >= 20) {
		if (details.length > 0 && count > 0) {
			items.push({
				id: "mpi.home.summary",
				k: "button",
				p: {
					role: "mpi.home.summary.btn",
					variant: "quiet",
					size: "sm",
					text: details.join("   ·   "),
					title: "Open Agents board",
					actions: { click: "launcher-agents" },
				},
			});
		} else if (!mobile) {
			const send = keyDisplayText("app.home.send");
			const attach = keyDisplayText("app.home.attach");
			const hints = [send && `${send} to start`, count && attach && `${attach} for agents`].filter(Boolean);
			const summary = (details.length ? details : hints).join("   ·   ");
			if (summary) items.push({ id: "mpi.home.summary", k: "text", p: { role: "mpi.home.summary", text: summary } });
		}
	}
	const updates = launcher?.packageUpdates;
	if (updates?.length) {
		items.push({
			id: "mpi.home.updates.card",
			k: "card",
			p: {
				role: "mpi.home.updates",
				variant: "bare",
				head: "Package updates",
				end: "mpi.home.updates",
				icon: "download",
				meta: String(updates.length),
				collapsible: true,
				collapsed: false,
			},
			c: [
				{
					id: "mpi.home.updates.list",
					k: "scroll",
					p: { gap: "xs", max: { h: "8lines" } },
					c: updates.map((name, index) => {
						const text = singleLinePreview(name);
						const scope = text.startsWith("@") ? text.indexOf("/") + 1 : 0;
						return {
							id: `mpi.home.updates.${index}`,
							k: "text",
							p: scope
								? { spans: [{ t: text.slice(0, scope), s: "muted" }, { t: text.slice(scope) }] }
								: { text },
						};
					}),
				},
				{
					id: "mpi.home.updates",
					k: "button",
					p: {
						role: "mpi.home.updates.btn",
						variant: "quiet",
						icon: "copy",
						text: PACKAGE_UPDATE_COMMAND,
						title: "Copy update command",
						actions: { click: "launcher-updates" },
					},
				},
			],
		});
	}
	return {
		main: [
			{
				id: "mpi.home.launcher",
				k: "col",
				p: { role: "mpi.home.launcher", mark: `rows-${tabBar.rows}`, grow: 1 },
				c: items,
			},
		],
		dock: [],
		tabBarNode: tabBar.node,
		caretOverlay: composer?.caretOverlay,
		focusId: composer?.focusId ?? null,
	};
}

export class TspHomeSurfaceProjector {
	private readonly dockHelper = new TspDockProjector();
	private lastRosterLength: number | undefined;
	private lastVisibleIndices: readonly number[] = [];
	private lastPackageUpdates: readonly string[] = [];
	private lastSelectedWorkdir: string | undefined;
	private lastViewportMobile = false;

	build(input: HomeSurfaceInput): HomeSurfaceProjection {
		const { mode, tabBarModel, viewModel, context } = input;
		this.lastViewportMobile = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
		// Shared Multi-Tab strip pinned at top of `layer` so tabs stay at the top edge.
		const tabBar = buildTabBar(
			tabBarModel,
			context,
			(id) => {
				const preview = input.getTabPreview?.(id);
				const agent = viewModel?.agents.find((entry) => entry.card.id === id);
				if (!agent) return preview;
				const { card, messages } = agent;
				return {
					...preview,
					workdir: card.workdir ?? preview?.workdir,
					model: preview?.model ?? card.model,
					context: card.contextWindow > 0 ? formatContextUsage(card.tokens, card.contextWindow) : preview?.context,
					recentUser: preview?.recentUser ?? messages.findLast((message) => message.role === "user")?.text,
				};
			},
			{ screenSurface: true },
		);
		const tabBarNode = tabBar.node;

		const main: TspNode[] = [];
		const dock: TspNode[] = [];
		let selectedRowId: string | undefined;

		if (mode === "launcher") {
			this.lastRosterLength = viewModel?.agents.length;
			this.lastVisibleIndices = [];
			this.lastPackageUpdates = input.launcher?.packageUpdates ?? [];
			this.lastSelectedWorkdir = undefined;
			return buildLauncher(input, tabBar);
		} else if (viewModel) {
			const now = Date.now();
			const cards = viewModel.agents.map((a) => a.card);
			const visibleIndices = visibleRosterIndices(viewModel.nonIdleOnly, cards);
			this.lastRosterLength = viewModel.agents.length;
			this.lastVisibleIndices = visibleIndices;
			this.lastPackageUpdates = [];
			const hasValidSelectedIndex =
				Number.isInteger(viewModel.selectedIndex) &&
				viewModel.selectedIndex >= 0 &&
				viewModel.selectedIndex < viewModel.agents.length;
			const selectedRosterIdx =
				hasValidSelectedIndex && visibleIndices.includes(viewModel.selectedIndex)
					? viewModel.selectedIndex
					: (visibleIndices[0] ?? -1);
			const selectedEntry =
				selectedRosterIdx >= 0 && selectedRosterIdx < viewModel.agents.length
					? viewModel.agents[selectedRosterIdx]
					: undefined;
			this.lastSelectedWorkdir = selectedEntry?.card.workdir;
			selectedRowId = selectedRosterIdx >= 0 ? `agent.${selectedRosterIdx}` : undefined;

			// Masthead (aligns with TUI `[ ← Home ]  AGENTS (N)  ...  MixCode vX.Y.Z`).
			const mastheadLeft: TspNode[] = [
				{
					id: "mpi.home.btn.home",
					k: "button",
					p: { icon: "back", text: "Home", size: "sm", role: "omp.btn", actions: { click: "home" } },
				},
				{
					id: "mpi.home.agents.badge",
					k: "badge",
					p: {
						text: `AGENTS (${viewModel.agents.length})`,
						tone: "accent",
						title: "Toggle non-idle filter (Ctrl+F)",
						actions: { click: "toggle-non-idle" },
					},
				},
			];
			if (viewModel.workingCount > 0) {
				mastheadLeft.push({
					id: "mpi.home.working.badge",
					k: "badge",
					p: { text: `${viewModel.workingCount} working`, tone: "pending" },
				});
			}
			if (viewModel.waitingCount > 0) {
				mastheadLeft.push({
					id: "mpi.home.waiting.badge",
					k: "badge",
					p: { text: `${viewModel.waitingCount} input`, tone: "warning" },
				});
			}

			const mastheadRightText = compactWorkdir(singleLinePreview(viewModel.workdir), 44);
			main.push({
				id: "mpi.home.agents",
				k: "col",
				p: {
					role: "mpi.home.agents",
					aria: "Agents",

					gap: "sm",
					grow: 1,
					...(tabBar.rows > 1 ? { mark: `rows-${Math.min(tabBar.rows, 5)}` } : {}),
				},
				c: [
					{
						id: "mpi.home.masthead",
						k: "row",
						p: { role: "mpi.agents.masthead", gap: "sm", wrap: true },
						c: [
							...mastheadLeft,
							{
								id: "mpi.home.masthead.meta",
								k: "text",
								p: {
									text: `${mastheadRightText} · MixCode v${viewModel.version}`,
									tone: "muted",
									role: "mpi.agents.masthead-meta",
									wrap: "none",
								},
							},
						],
					},
					{
						id: "mpi.home.board",
						k: "col",
						p: { role: "mpi.agents.board", gap: "none" },
						c: [
							{
								id: "mpi.home.split",
								k: "row",
								p: {
									role: "mpi.home.split",
									gap: "none",
									align: "stretch",
									wrap: true,
								},
								c: [
									{
										id: "mpi.home.roster.col",
										k: "col",
										p: { role: "mpi.home.roster-col", gap: "none", basis: "40ch", grow: 1 },
										c: [
											{
												id: "mpi.home.bar",
												k: "row",
												p: { role: "mpi.agents.roster-head", gap: "xs", wrap: true },
												c: [
													{
														id: "mpi.home.roster.title",
														k: "text",
														p: {
															text: `Agents ${visibleIndices.length}`,
															role: "mpi.agents.roster-title",
															wrap: "none",
														},
													},
													{
														id: "mpi.home.btn.filter",
														k: "button",
														p: {
															icon: viewModel.nonIdleOnly ? "funnel" : "funnel-x",
															text: viewModel.nonIdleOnly ? "Active" : "All",
															size: "sm",
															role: "omp.btn",
															on: viewModel.nonIdleOnly,
															title: "Toggle non-idle filter (Ctrl+F)",
															actions: { click: "toggle-non-idle" },
														},
													},
													{
														id: "mpi.home.roster.actions",
														k: "row",
														p: { role: "mpi.agents.roster-actions", gap: "xs" },
														c: [
															{
																id: "mpi.home.btn.new",
																k: "button",
																p: {
																	icon: "plus",
																	text: "New",
																	size: "sm",
																	variant: "primary",
																	title: "Start a new session",
																	actions: { click: "new-session" },
																},
															},
															{
																id: "mpi.home.btn.resume",
																k: "button",
																p: {
																	icon: "history",
																	text: "Resume",
																	size: "sm",
																	role: "omp.btn",
																	title: "Resume a saved session",
																	actions: { click: "resume" },
																},
															},
														],
													},
												],
											},
											{
												id: TSP_HOME_ROSTER_ID,
												k: "scroll",
												p: {
													role: "mpi.home.roster-pane",
													gap: "none",
													variant: "bar",
													bar: "auto",
													grow: 1,
												},
												c: buildGroupedRosterNodes(viewModel, visibleIndices, selectedRosterIdx, now),
											},
										],
									},
									{
										id: "mpi.home.detail.pane",
										k: "col",
										p: { role: "mpi.home.detail-pane", gap: "sm", basis: "60ch", grow: 1 },
										c: buildPeekPaneNodes(viewModel, selectedEntry, selectedRosterIdx, now),
									},
								],
							},
							{
								id: "mpi.home.footer",
								k: "row",
								p: { role: "mpi.agents.footer", gap: "md", wrap: true },
								c: [
									{
										id: "mpi.home.ft.home",
										k: "row",
										p: { gap: "xs", role: "mpi.agents.hint", actions: { click: "home" } },
										c: [
											{ id: "mpi.home.ft.home.k", k: "kbd", p: { keys: ["left"] } },
											{
												id: "mpi.home.ft.home.t",
												k: "text",
												p: { text: "Home", tone: "muted", wrap: "none" },
											},
										],
									},
									{
										id: "mpi.home.ft.sel",
										k: "row",
										p: { gap: "xs", role: "mpi.agents.hint" },
										c: [
											...["up", "down", "j", "k"].map((key) => ({
												id: `mpi.home.ft.sel.${key}`,
												k: "kbd",
												p: { keys: [key] },
											})),
											{
												id: "mpi.home.ft.sel.t",
												k: "text",
												p: { text: "select", tone: "muted", wrap: "none" },
											},
										],
									},
									{
										id: "mpi.home.ft.att",
										k: "row",
										p: { gap: "xs", role: "mpi.agents.hint" },
										c: [
											{ id: "mpi.home.ft.att.right", k: "kbd", p: { keys: ["right"] } },
											{ id: "mpi.home.ft.att.enter", k: "kbd", p: { keys: ["enter"] } },
											{
												id: "mpi.home.ft.att.t",
												k: "text",
												p: { text: "attach", tone: "muted", wrap: "none" },
											},
										],
									},
									{
										id: "mpi.home.ft.flt",
										k: "row",
										p: { gap: "xs", role: "mpi.agents.hint", actions: { click: "toggle-non-idle" } },
										c: [
											{ id: "mpi.home.ft.flt.k", k: "kbd", p: { keys: ["ctrl", "f"] } },
											{
												id: "mpi.home.ft.flt.t",
												k: "text",
												p: {
													text: viewModel.nonIdleOnly ? "all" : "non-idle",
													tone: "muted",
													wrap: "none",
												},
											},
										],
									},
								],
							},
						],
					},
				],
			});
		}

		return { main, dock, tabBarNode, focusId: null, selectedRowId };
	}

	handleEvent(event: TspEvent, editor: EditorComponent | undefined, handlers: HomeSurfaceEventHandlers): boolean {
		const isValidAgentIndex = (idx: number): boolean =>
			Number.isInteger(idx) && idx >= 0 && (this.lastRosterLength === undefined || idx < this.lastRosterLength);

		if (event.ev === "change" && event.id?.startsWith(KEEP_ALIVE_SWITCH_PREFIX) && typeof event.value === "boolean") {
			const tabId = event.id.slice(KEEP_ALIVE_SWITCH_PREFIX.length);
			if (tabId) handlers.onSetTabKeepAlive?.(tabId, event.value);
			return true;
		}

		if (event.ev === "action" && typeof event.act === "string") {
			if (event.act.startsWith("select-agent:")) {
				const idx = Number.parseInt(event.act.slice("select-agent:".length), 10);
				if (isValidAgentIndex(idx)) {
					handlers.onSelectAgent(idx);
				}
				return true;
			}
			if (event.act.startsWith("attach-agent:")) {
				const idx = Number.parseInt(event.act.slice("attach-agent:".length), 10);
				if (isValidAgentIndex(idx)) {
					handlers.onAttachAgent(idx);
				}
				return true;
			}
			if (event.act === "jump-start" || event.act === "jump-end") {
				const edge = event.act === "jump-start" ? "start" : "end";
				if (handlers.onJumpToEdge) {
					handlers.onJumpToEdge(edge);
					return true;
				}
				if (this.lastVisibleIndices.length > 0) {
					const target =
						edge === "start"
							? this.lastVisibleIndices[0]!
							: this.lastVisibleIndices[this.lastVisibleIndices.length - 1]!;
					handlers.onSelectAgent(target);
				}
				return true;
			}
			if (event.act === "open-workdir" && event.id === "mpi.home.workdir") {
				handlers.onOpenWorkdirPicker?.();
				return true;
			}
			if (event.act === "launcher-agents") {
				handlers.onLauncherAction?.("agents");
				return true;
			}
			if (event.act === "launcher-resume") {
				handlers.onLauncherAction?.("resume");
				return true;
			}
			if (event.act === "launcher-new-session") {
				handlers.onLauncherAction?.("new-session");
				return true;
			}
			if (event.act === "launcher-updates") {
				handlers.onPackageUpdates?.(this.lastPackageUpdates);
				return true;
			}
			if (event.act.startsWith("cycle-agent-color:")) {
				const tabId = event.act.slice("cycle-agent-color:".length);
				if (tabId) handlers.onCycleAgentColor?.(tabId);
				return true;
			}
			if (event.act === "copy-agent-workdir") {
				if (this.lastSelectedWorkdir) {
					handlers.onCopyText?.(this.lastSelectedWorkdir, "Working directory");
				}
				return true;
			}
			if (event.act === "toggle-non-idle") {
				handlers.onToggleNonIdle?.();
				return true;
			}
			if (event.act === "home" || event.act === "new-session" || event.act === "resume") {
				handlers.onAction(event.act);
				return true;
			}
		}

		if (editor) {
			const dockHandlers: DockEventHandlers = {
				onSelectTab: handlers.onSelectTab,
				onSetTabKeepAlive: handlers.onSetTabKeepAlive,
				onOpenTabJump: handlers.onOpenTabJump,
				onSendPrompt: handlers.onSubmitPrompt,
				onSelectAutocomplete: handlers.onSelectAutocomplete,
				onDismissAutocomplete: handlers.onDismissAutocomplete,
				onOpenModelPicker: handlers.onOpenModelPicker,
				onOpenThinkingPicker: handlers.onOpenThinkingPicker,
				onOpenDraftEditor: handlers.onOpenDraftEditor,
			};
			if (this.dockHelper.handleEvent(event, editor, dockHandlers, TSP_HOME_EDITOR_ID, this.lastViewportMobile)) {
				return true;
			}
		}

		return false;
	}
}
