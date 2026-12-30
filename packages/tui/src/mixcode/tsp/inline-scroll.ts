// Per-tab reading positions for Tern's shared inline viewport.
import type { TspEvent, TspFrameOp, TspNode, TspRegionDocument } from "./types.ts";

// Inline main has no scroll event. Tern exposes its pane offset through scroll() timelines,
// and reports a scroll node's viewport on a scroll op. Measure in layer so main keeps native
// work folding, selection and virtualization. An inactive timeline defaults to following the end.
const range = 1_000_000;
const origin = 10;
const readingWidth = 5;
const followingWidth = 10;
export const INLINE_SCROLL_SHEET = "mpi-tab-scroll";
const sheet = {
	name: INLINE_SCROLL_SHEET,
	css: `@keyframes mpi-offset { from {height:${origin}px} to {height:${range + origin}px} }
@keyframes mpi-follow { from {width:${readingWidth}px} to {width:${followingWidth}px} }
[data-role="mpi.scroll.meter"] {
	position:absolute; left:0; top:0; width:${followingWidth}px; height:${origin}px; opacity:0; pointer-events:none;
	animation:mpi-offset linear both,mpi-follow linear both;
	animation-timeline:scroll(),scroll(); animation-range:0px ${range}px,calc(100% - 1px) 100%;
}
[data-role="mpi.scroll.tick"] {flex:none; height:${range + 100}px}
[data-role="mpi.scroll.pin"] {position:absolute; width:1px; height:0!important; margin:0!important; pointer-events:none}
[data-role="mpi.scroll.end"] {height:0!important; margin:0!important; pointer-events:none}`,
};

const pinId = "mpi.scroll.pin";
const meter: TspNode = {
	id: "mpi.scroll.meter",
	k: "scroll",
	p: { role: "mpi.scroll.meter", report: true },
	c: [{ id: "mpi.scroll.tick", k: "el", p: { tag: "div", role: "mpi.scroll.tick" } }],
};

export class InlineScrollMemory {
	private readonly offsets = new Map<string, number>();
	private pending?: { surface: string; timer: ReturnType<typeof setTimeout>; sent: boolean };
	private restore?: {
		surface: string;
		offset: number | undefined;
		phase: "mount" | "ready" | "reveal";
		seq: number;
	};
	private scrolledAway = false;

	get measuring(): boolean {
		return this.pending !== undefined;
	}

	capture(surface: string, resume: () => void): void {
		// A hidden window or an older client may acknowledge the op without reporting a size.
		const timer = setTimeout(() => {
			this.pending = undefined;
			resume();
		}, 250);
		timer.unref?.();
		this.pending = { surface, timer, sent: false };
		this.restore = undefined;
	}

	takeMeasurement(surface: string): TspFrameOp | undefined {
		if (!this.pending || this.pending.surface !== surface || this.pending.sent) return undefined;
		this.pending.sent = true;
		return ["scroll", meter.id, "end"];
	}

	receive(event: TspEvent): boolean {
		if (event.ev !== "scroll" || event.id !== meter.id || !this.pending?.sent || event.sf !== this.pending.surface)
			return false;
		const { surface, timer } = this.pending;
		clearTimeout(timer);
		this.pending = undefined;
		const value = event.value;
		if (!value || typeof value !== "object" || !("view" in value)) return true;
		const view = value.view;
		if (!view || typeof view !== "object" || !("w" in view) || !("h" in view)) return true;
		if (view.w === followingWidth) {
			this.offsets.delete(surface);
			this.scrolledAway = false;
		} else if (view.w === readingWidth && typeof view.h === "number" && view.h >= origin && view.h < range + origin) {
			this.offsets.set(surface, Math.round(view.h - origin));
			this.scrolledAway = true;
		}
		return true;
	}

	forget(surface: string): void {
		this.offsets.delete(surface);
		if (this.restore?.surface === surface) this.restore = undefined;
		if (this.pending?.surface === surface) {
			clearTimeout(this.pending.timer);
			this.pending = undefined;
		}
	}

	clear(): void {
		if (this.pending) clearTimeout(this.pending.timer);
		this.pending = undefined;
		this.restore = undefined;
		this.offsets.clear();
		this.scrolledAway = false;
	}

	project(
		doc: TspRegionDocument,
		surface: string,
		seq: number,
		activating: boolean,
		extra: TspFrameOp[],
	): TspRegionDocument {
		if (activating) {
			const offset = this.offsets.get(surface);
			this.offsets.delete(surface);
			this.restore =
				offset !== undefined || this.scrolledAway ? { surface, offset, seq, phase: "mount" } : undefined;
			this.scrolledAway = false;
		}
		if (!doc.main?.some((node) => node.k !== "spacer" && node.p?.chatPart !== "welcome")) {
			this.restore = undefined;
			return doc;
		}
		if (extra.some((op) => op[0] === "reveal")) this.restore = undefined;
		const layer = [...(doc.layer ?? []), meter];
		const stylesheets = [...(doc.stylesheets ?? []), sheet];
		if (this.restore?.surface !== surface) return { ...doc, layer, stylesheets };
		if (activating && this.restore.offset !== undefined) extra.push(["reveal", pinId, "start"]);
		if (this.restore.phase === "ready") {
			extra.push(["reveal", pinId, "start"]);
			this.restore.phase = "reveal";
			this.restore.seq = seq;
		}
		const { offset } = this.restore;
		if (offset !== undefined) {
			stylesheets.push({ name: "mpi-tab-position", css: `[data-role="mpi.scroll.pin"]{top:${offset}px}` });
		}
		const pin: TspNode = {
			id: pinId,
			k: "el",
			p: { tag: "div", role: offset === undefined ? "mpi.scroll.end" : pinId },
		};
		return { ...doc, main: [...doc.main, pin], layer, stylesheets };
	}

	ack(surface: string, seq: number): boolean {
		const restore = this.restore;
		if (!restore || restore.surface !== surface || seq < restore.seq) return false;
		// Until the first draw Tern resolves reveal against the block's estimated bounds.
		if (restore.phase === "mount") restore.phase = "ready";
		else if (restore.phase === "reveal") this.restore = undefined;
		return true;
	}
}
