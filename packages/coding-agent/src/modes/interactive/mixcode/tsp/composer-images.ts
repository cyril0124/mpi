import { readFileSync, statSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import { getKeybindings, type TspNode, type TspRenderContext } from "@earendil-works/pi-tui";
import type { ClipboardImage } from "../../../../utils/clipboard-image.ts";
import { detectSupportedImageMimeType } from "../../../../utils/mime.ts";
import { resolvePath } from "../../../../utils/paths.ts";
import type { MixcodePromptEditor } from "../../components/mixcode/input-dock/prompt-editor.ts";

const MAX_DRAFT_BYTES = 20 * 1024 * 1024;
const IMAGE_MARKER = /\[Image #([1-9]\d*)\]/g;

interface DraftImage extends ClipboardImage {
	readonly id: number;
	blob?: string;
}

/** A paste belongs to the draft that received it, not the tab focused when the clipboard resolves. */
export class TspComposerImages {
	private readonly editor: MixcodePromptEditor;
	private readonly cwd: () => string;
	private readonly entries = new Map<number, DraftImage>();
	private nextId = 1;
	private pending?: string[];

	constructor(editor: MixcodePromptEditor, cwd: () => string) {
		this.editor = editor;
		this.cwd = cwd;
	}

	get busy(): boolean {
		return this.pending !== undefined;
	}

	deferInput(data: string): boolean {
		if (!this.pending) return false;
		this.pending.push(data);
		return true;
	}

	async pasteClipboard(read: () => Promise<void>, canReplay: () => boolean = () => true): Promise<void> {
		const queued: string[] = [];
		this.pending = queued;
		try {
			await read();
		} finally {
			this.pending = undefined;
			for (const data of queued) {
				if (
					this.editor.tspImages !== this ||
					!this.editor.focused ||
					this.editor.shouldBlockEditorInput?.() ||
					!canReplay()
				) {
					break;
				}
				this.editor.handleInput(data);
			}
		}
	}

	pastePaths(text: string): boolean {
		if (text.length > 32768) return false;
		const paths = text
			.trim()
			.split(/\r?\n/)
			.map((line) =>
				line
					.trim()
					.replace(/^(["'])(.*)\1$/, "$2")
					.replaceAll("\\ ", " "),
			);
		if (!paths.every((file) => /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(file) && !/\p{Cc}/u.test(file))) return false;
		const images: ClipboardImage[] = [];
		let remaining = MAX_DRAFT_BYTES;
		try {
			for (const file of paths) {
				const path = resolvePath(file, this.cwd());
				const stat = statSync(path);
				if (!stat.isFile() || stat.size > remaining) return false;
				const bytes = readFileSync(path);
				const mimeType = detectSupportedImageMimeType(bytes);
				if (!mimeType) return false;
				images.push({ bytes, mimeType });
				remaining -= bytes.length;
			}
		} catch {
			return false;
		}
		return this.insert(images);
	}

	insert(images: readonly ClipboardImage[]): boolean {
		const text = this.editor.getText();
		const active = new Set([...this.ranges(text)].map(({ image }) => image.id));
		let size = 0;
		for (const entry of this.entries.values()) {
			if (active.has(entry.id)) size += entry.bytes.length;
			else this.entries.delete(entry.id);
		}
		for (const image of images) size += image.bytes.length;
		if (size > MAX_DRAFT_BYTES) return false;
		const markers = images.map((image) => {
			while (text.includes(`[Image #${this.nextId}]`)) this.nextId++;
			const id = this.nextId++;
			this.entries.set(id, { ...image, id });
			return `[Image #${id}]`;
		});
		const { cursorOffset } = this.editor.getTspEditorSnapshot();
		const separator = text.slice(0, cursorOffset).endsWith("]") ? " " : "";
		this.editor.insertTextAtCursor(separator + markers.join(" "));
		return true;
	}

	private *ranges(text: string) {
		if (!this.entries.size) return;
		for (const match of text.matchAll(IMAGE_MARKER)) {
			const image = this.entries.get(Number(match[1]));
			if (image) yield { image, from: match.index, to: match.index + match[0].length, label: match[0] };
		}
	}

	hasImages(text: string): boolean {
		return !this.ranges(text).next().done;
	}

	take(text: string): ImageContent[] | undefined {
		if (!this.entries.size) return undefined;
		const images: ImageContent[] = [];
		const seen = new Set<number>();
		for (const { image } of this.ranges(text)) {
			if (seen.has(image.id)) continue;
			seen.add(image.id);
			images.push({ type: "image", mimeType: image.mimeType, data: Buffer.from(image.bytes).toString("base64") });
		}
		this.entries.clear();
		return images.length ? images : undefined;
	}

	restore(text: string, images: readonly ImageContent[]): string {
		let index = 0;
		const restored = new Map<string, string>();
		return text.replace(IMAGE_MARKER, (marker) => {
			const existing = restored.get(marker);
			if (existing) return existing;
			const image = images[index++];
			if (!image) return marker;
			while (text.includes(`[Image #${this.nextId}]`) || this.entries.has(this.nextId)) this.nextId++;
			const id = this.nextId++;
			this.entries.set(id, { id, bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType });
			const nextMarker = `[Image #${id}]`;
			restored.set(marker, nextMarker);
			return nextMarker;
		});
	}

	handleDelete(data: string): boolean {
		if (!this.entries.size) return false;
		const keys = getKeybindings();
		const backward = keys.matches(data, "tui.editor.deleteCharBackward");
		if (!backward && !keys.matches(data, "tui.editor.deleteCharForward")) return false;
		const { text, cursorOffset } = this.editor.getTspEditorSnapshot();
		for (const { from, to } of this.ranges(text)) {
			if ((backward ? to : from) === cursorOffset) return this.editor.handleTspEdit(from, to, "");
		}
		return false;
	}

	remove(nodeId: string): void {
		const { text, cursorOffset } = this.editor.getTspEditorSnapshot();
		for (const { image, from, to } of this.ranges(text)) {
			if (nodeId !== `mpi.image.${image.id}.remove`) continue;
			const cursor = cursorOffset <= from ? cursorOffset : Math.max(from, cursorOffset - (to - from));
			this.editor.handleTspEdit(from, to, "", cursor);
			return;
		}
	}

	project(text: string, context: TspRenderContext) {
		if (!this.entries.size) return undefined;
		const cards: TspNode[] = [];
		const decor = [];
		const shown = new Set<number>();
		for (const { image, from, to, label } of this.ranges(text)) {
			image.blob ??= context.registerBlob(image.bytes, image.mimeType);
			const blob = image.blob;
			decor.push({ from, to, s: "accent strong", atom: true, blob });
			if (shown.has(image.id)) continue;
			shown.add(image.id);
			const id = `mpi.image.${image.id}`;
			cards.push({
				id,
				k: "card",
				p: { role: "omp.composer.chip", kind: "image", tone: "accent", head: label },
				c: [
					{
						id: `${id}.preview`,
						k: "image",
						p: { blob, alt: label, max: { w: "12ch", h: "4lines" }, actions: { click: "zoom" } },
					},
					{
						id: `${id}.remove`,
						k: "button",
						p: {
							icon: "x",
							title: "Remove image",
							aria: `Remove ${label}`,
							size: "sm",
							actions: { click: "remove-image" },
						},
					},
				],
			});
		}
		if (!cards.length) return undefined;
		const row: TspNode = {
			id: "mpi.composer.attachments",
			k: "row",
			p: { role: "omp.composer.chips", composerPart: "attachments", gap: "sm", wrap: true },
			c: cards,
		};
		return { row, decor };
	}
}
