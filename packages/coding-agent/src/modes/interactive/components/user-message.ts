import { Container, Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getHighlightLanguageCount } from "../../../utils/syntax-highlight.ts";
import { getGlobalTheme, getMarkdownTheme, type Theme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { ClockedMessageBody, formatMessageClock, isMessageClockHidden } from "./mixcode/message-clock.ts";

/**
 * Lines a message block may hold before it is split into several blocks.
 *
 * The bound is on the message's own lines, and the conservative character bound below
 * keeps a chunk from wrapping into far more rows than that on a narrow terminal.
 */
export const OVERSIZED_MESSAGE_MAX_LINES = 200;
/** Characters a message block may hold before it is split. One very long line is cut too. */
export const OVERSIZED_MESSAGE_MAX_CHARS = 12_000;

/** Zone marks a block paints: a split message carries them only at its two ends. */
export type UserMessageZoneMarks = "both" | "start" | "end" | "none";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * Split a message body that is too large to render as one block, cutting at line
 * boundaries and at `maxChars` inside a line that is longer than that on its own.
 *
 * The transcript paints a windowed block as a whole, so one enormous block costs its
 * full render every time it is shown; chunks keep that cost proportional to the rows
 * on screen and let the transcript estimate the rest.
 */
export function splitOversizedUserMessage(
	text: string,
	maxLines = OVERSIZED_MESSAGE_MAX_LINES,
	maxChars = OVERSIZED_MESSAGE_MAX_CHARS,
): Array<{ text: string; marks: UserMessageZoneMarks }> {
	const sourceLines = text.split("\n");
	if (sourceLines.length <= maxLines && text.length <= maxChars) return [{ text, marks: "both" }];
	const pieces: string[] = [];
	let current: string[] = [];
	let size = 0;
	const flush = (): void => {
		if (current.length === 0) return;
		pieces.push(current.join("\n"));
		current = [];
		size = 0;
	};
	for (const line of sourceLines) {
		for (let offset = 0; offset < Math.max(1, line.length); offset += maxChars) {
			const slice = line.slice(offset, offset + maxChars);
			if (current.length >= maxLines || size + slice.length + 1 > maxChars) flush();
			current.push(slice);
			size += slice.length + 1;
		}
	}
	flush();
	return pieces.map((piece, index) => ({
		text: piece,
		marks: index === 0 ? "start" : index === pieces.length - 1 ? "end" : "none",
	}));
}

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	private text: string;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	/** Send time of the message, drawn at the right end of the block's first row. */
	private sentAt: number | undefined;
	/** Which ends of the message the shell prompt zone markers belong to. */
	private readonly marks: UserMessageZoneMarks;
	/** Last rendered block, reused while the width and the content are unchanged. */
	private renderedLines: readonly string[] | undefined;
	private renderedWidth = -1;
	private renderedTheme: Theme | undefined;
	private renderedLanguageCount = -1;
	private renderedClockHidden = false;
	/** Set while `invalidate` has dropped the memo but the next paint has not rebuilt it yet. */
	private rebuildPending = false;

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		marks: UserMessageZoneMarks = "both",
		sentAt?: number,
	) {
		super();
		this.text = text;
		this.marks = marks;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.sentAt = sentAt;
		this.rebuild();
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}

	/** The message text this block renders. */
	getText(): string {
		return this.text;
	}

	/**
	 * Drop the memo; the next paint rebuilds lazily. See AssistantMessageComponent.invalidate.
	 *
	 * Content is rebuilt from the fields this component keeps. A replaced Markdown transformer only
	 * takes effect through that rebuild: the body's own cache holds the lines the previous
	 * transformer chain produced.
	 *
	 * Rebuilding replaces the subtree lazily, so a background tab does not pay for a subtree walk.
	 */
	override invalidate(): void {
		this.rebuildPending = true;
		this.renderedLines = undefined;
	}

	private rebuild(): void {
		this.rebuildPending = false;
		this.renderedLines = undefined;
		this.clear();
		// The Markdown pads and colors its own background: a Box around it would keep a second full-width copy of every
		// line, with identical output.
		const body = new Markdown(
			this.text,
			this.outputPad,
			1,
			this.markdownTheme,
			{
				color: (content: string) => theme.fg("userMessageText", content),
				bgColor: (content: string) => theme.bg("userMessageBg", content),
			},
			{
				preserveOrderedListMarkers: true,
				preserveBackslashEscapes: true,
				transform: createMarkdownTransform(
					"user",
					() => false,
					this.markdownTransformers,
					this.messageId,
					this.timestamp,
				),
			},
		);
		// The clock takes cells off the body's width, which the body leaves unpainted, so the
		// right end of the first text row is painted with the block's own background.
		this.addChild(
			new ClockedMessageBody(
				body,
				formatMessageClock(this.sentAt),
				(content) => theme.bg("userMessageBg", theme.fg("dim", content)),
				this.outputPad,
			),
		);
	}

	override render(width: number): readonly string[] {
		const currentTheme = getGlobalTheme();
		const languageCount = getHighlightLanguageCount();
		const clockHidden = isMessageClockHidden();
		if (
			this.rebuildPending ||
			this.renderedTheme !== currentTheme ||
			this.renderedLanguageCount !== languageCount ||
			this.renderedClockHidden !== clockHidden
		) {
			this.rebuild();
		}
		if (this.renderedLines && this.renderedWidth === width) {
			return this.renderedLines;
		}

		const lines = super.render(width);
		this.renderedLines = lines;
		if (lines.length > 0 && this.marks !== "none") {
			// Container output is shared across frames. Only blocks that carry markers need a copy.
			const zoned = [...lines];
			if (this.marks === "both" || this.marks === "start") zoned[0] = OSC133_ZONE_START + zoned[0];
			if (this.marks === "both" || this.marks === "end") {
				zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			}
			this.renderedLines = zoned;
		}
		this.renderedWidth = width;
		this.renderedTheme = currentTheme;
		this.renderedLanguageCount = languageCount;
		this.renderedClockHidden = clockHidden;
		return this.renderedLines;
	}
}
