// Tern sends a one-use OSC 5522 offer per paste. Its replies can interleave with keys and other reads.
export interface TspPasteTarget {
	isCurrent(): boolean;
	isCancel(key: string): boolean;
	text(text: string): void;
	image?(bytes: Uint8Array, mime: string): boolean;
	error(message: string): void;
}

const TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "text/plain"];
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_READS = 8;
const MAX_PENDING_INPUTS = 8192;
const TIMEOUT_MS = 15000;
const NAME = Buffer.from("MixCode paste").toString("base64");
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

interface Offer {
	password: string;
	primary: boolean;
	types: Set<string>;
}

interface PasteRead {
	kind: "paste";
	complete: boolean;
	error?: string;
	id: string;
	mime: string;
	target: TspPasteTarget;
	chunks: Buffer[];
	size: number;
	started: boolean;
	timer: ReturnType<typeof setTimeout>;
}

type Delivery = PasteRead | { kind: "input" | "submit"; run: () => void };

export class TspPasteReader {
	private readonly write: (data: string) => void;
	private readonly target: () => TspPasteTarget;
	private offer?: Offer;
	private nextId = 0;
	private readonly reads = new Map<string, PasteRead>();
	private failed = false;
	private pending: Delivery[] = [];
	private bytes = 0;

	constructor(write: (data: string) => void, target: () => TspPasteTarget) {
		this.write = write;
		this.target = target;
	}

	reset(): void {
		this.offer = undefined;
		for (const read of this.reads.values()) clearTimeout(read.timer);
		this.reads.clear();
		this.failed = false;
		this.bytes = 0;
		this.pending = [];
	}

	get busy(): boolean {
		return this.pending.length > 0;
	}

	defer(kind: "input" | "submit", run: () => void, key?: string): void {
		const first = this.pending[0];
		if (first?.kind === "paste" && key && first.target.isCancel(key)) {
			this.reset();
			first.target.error("Paste cancelled.");
			return;
		}
		if (this.pending.length >= MAX_PENDING_INPUTS) {
			this.reset();
			this.target().error("Paste cancelled: too much pending input.");
			return;
		}
		this.pending.push({ kind, run });
	}

	receive(body: string): void {
		const sep = body.indexOf(";");
		const header = sep === -1 ? body : body.slice(0, sep);
		const payload = sep === -1 ? "" : body.slice(sep + 1);
		const fields = new Map<string, string>();
		for (const field of header!.split(":")) {
			const eq = field.indexOf("=");
			if (eq > 0) fields.set(field.slice(0, eq), field.slice(eq + 1));
		}
		if (fields.get("type") !== "read") return;
		const id = fields.get("id");
		const status = fields.get("status");
		const mime = Buffer.from(fields.get("mime") ?? "", "base64").toString("utf8");
		if (id === undefined) {
			const password = fields.get("pw");
			if (status === "OK") {
				this.offer =
					password && password.length <= 1024 && BASE64.test(password)
						? { password, primary: fields.get("loc") === "primary", types: new Set() }
						: undefined;
				return;
			}
			const offer = this.offer;
			if (!offer || (password !== undefined && password !== offer.password)) return;
			if (status === "DATA") {
				const types = mime === "." ? Buffer.from(payload, "base64").toString("utf8").split(/\s+/) : [mime];
				for (const type of types) if (TYPES.includes(type)) offer.types.add(type);
			} else {
				this.offer = undefined;
				if (status === "DONE") this.request(offer);
			}
			return;
		}

		const read = this.reads.get(id);
		if (!read) return;
		if (status === "OK" && !read.started) {
			read.started = true;
			return;
		}
		if (status === "DONE" && read.started) {
			this.finish(read);
			return;
		}
		if (!read.started || status !== "DATA" || mime !== read.mime || (payload !== "" && !BASE64.test(payload))) {
			this.finish(read, "Clipboard read failed or returned invalid data.");
			return;
		}
		// Each chunk has independent base64 padding. UTF-8 characters may straddle chunks.
		const chunk = Buffer.from(payload, "base64");
		if (this.bytes + chunk.length > MAX_BYTES || read.chunks.length >= 16384) {
			this.finish(read, "Clipboard data exceeds the paste limit.");
			return;
		}
		read.timer.refresh();
		read.chunks.push(chunk);
		read.size += chunk.length;
		this.bytes += chunk.length;
	}

	private request(offer: Offer): void {
		const target = this.target();
		const mime = TYPES.find((type) => offer.types.has(type) && (type === "text/plain" || target.image));
		if (!mime || this.reads.size >= MAX_READS || this.pending.length >= MAX_PENDING_INPUTS) {
			target.error(mime ? "Too many simultaneous pastes." : "No supported clipboard data for this field.");
			return;
		}
		const id = `mpi-${++this.nextId}`;
		const timer = setTimeout(() => this.finish(read, "Clipboard read timed out."), TIMEOUT_MS);
		timer.unref();
		const read: PasteRead = {
			kind: "paste",
			complete: false,
			id,
			target,
			mime,
			timer,
			started: false,
			size: 0,
			chunks: [],
		};
		this.reads.set(id, read);
		this.pending.push(read);
		const loc = offer.primary ? ":loc=primary" : "";
		const encoded = Buffer.from(mime).toString("base64");
		this.write(`\x1b]5522;type=read:id=${id}${loc}:pw=${offer.password}:name=${NAME};${encoded}\x1b\\`);
	}

	private finish(read: PasteRead, error?: string): void {
		clearTimeout(read.timer);
		this.reads.delete(read.id);
		read.complete = true;
		read.error = error;
		// Replies may finish out of order. Release only the ready prefix, never a later Enter first.
		while (this.pending.length > 0) {
			const item = this.pending[0]!;
			if (item.kind === "paste" && !item.complete) break;
			this.pending.shift();
			if (item.kind === "paste") {
				if (!item.target.isCurrent()) {
					this.reset();
					return;
				}
				this.bytes -= item.size;
				if (item.error) {
					this.failed = true;
					item.target.error(item.error);
					continue;
				}
				if (item.size === 0) continue;
				const bytes = Buffer.concat(item.chunks, item.size);
				if (item.mime === "text/plain") item.target.text(bytes.toString("utf8"));
				else if (!item.target.image?.(bytes, item.mime)) this.failed = true;
			} else if (item.kind !== "submit" || !this.failed) {
				item.run();
			}
		}
		if (!this.busy) this.failed = false;
	}
}
