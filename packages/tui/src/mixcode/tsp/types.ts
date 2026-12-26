/**
 * Tern Surface Protocol (TSP) types and public opt-in interfaces for pi-tui.
 *
 * Components that know how to describe themselves semantically implement
 * {@link TspRenderable}; every other component falls back to rendering ANSI
 * rows via its existing `render(width)` method.
 */

export type TspSurfaceMode = "inline" | "screen" | "flow";

export type TspNodeProps = Record<string, unknown>;

export interface TspNode {
	readonly id: string;
	readonly k: string;
	readonly p?: TspNodeProps;
	readonly c?: readonly TspNode[];
}

export type TspFrameOp =
	| readonly ["add", string, string, string | null, TspNode]
	| readonly ["set", string, TspNodeProps]
	| readonly ["text", string, "append" | "replace", string]
	| readonly ["splice", string, number, number, string]
	| readonly ["move", string, string, string | null]
	| readonly ["del", string]
	| readonly ["settle", string]
	| readonly ["focus", string | null]
	| readonly ["reveal", string, "start" | "end" | "nearest"]
	| readonly ["scroll", string, "line-up" | "line-down" | "page-up" | "page-down" | "start" | "end"]
	| readonly ["suspend"]
	| readonly ["resume"];

export interface TspHelloCapabilities {
	readonly v: number;
	readonly term: string;
	readonly ver?: string;
	readonly kinds: ReadonlySet<string>;
	readonly features: ReadonlySet<string>;
	/** True when `hello` explicitly provided a `features` list (including `[]`). */
	readonly hasExplicitFeatures?: boolean;
	readonly apc: number;
	readonly credits: number;
	readonly cols: number;
	readonly cell?: { readonly w: number; readonly h: number };
	readonly dark: boolean;
	readonly reduceMotion: boolean;
	readonly hour12: boolean;
}

export interface TspHelloReplyRaw {
	readonly r: "hello";
	readonly v: number;
	readonly term?: string;
	readonly ver?: string;
	readonly kinds?: readonly string[];
	readonly features?: readonly string[];
	readonly apc?: number;
	readonly credits?: number;
	readonly cols?: number;
	readonly cell?: { readonly w: number; readonly h: number };
	readonly dark?: boolean;
	readonly reduceMotion?: boolean;
	readonly hour12?: boolean;
}

export interface TspBlobsReplyRaw {
	readonly r: "blobs";
	readonly have: readonly string[];
}

export type TspReply = TspHelloReplyRaw | TspBlobsReplyRaw | { readonly r: string; readonly [key: string]: unknown };

export interface TspEventBase {
	readonly ev: string;
	readonly sf?: string;
	readonly id?: string;
	readonly [key: string]: unknown;
}

export interface TspAckEvent extends TspEventBase {
	readonly ev: "ack";
	readonly sf: string;
	readonly s: number;
}

export interface TspResizeEvent extends TspEventBase {
	readonly ev: "resize";
	readonly cols: number;
	readonly cell?: { readonly w: number; readonly h: number };
}

export interface TspThemeEvent extends TspEventBase {
	readonly ev: "theme";
	readonly dark: boolean;
}

export interface TspMotionEvent extends TspEventBase {
	readonly ev: "motion";
	readonly reduceMotion: boolean;
}

export interface TspFeaturesEvent extends TspEventBase {
	readonly ev: "features";
	readonly features: readonly string[];
}

export interface TspGoneEvent extends TspEventBase {
	readonly ev: "gone";
	readonly ids: readonly string[];
}

export interface TspErrorEvent extends TspEventBase {
	readonly ev: "error";
	readonly msg: string;
	readonly s?: number;
	readonly op?: number;
}

export interface TspEditEvent extends TspEventBase {
	readonly ev: "edit";
	readonly sf: string;
	readonly id: string;
	readonly from: number;
	readonly to: number;
	readonly text: string;
	readonly cursor?: number;
	readonly len?: number;
}

export interface TspUndoEvent extends TspEventBase {
	readonly ev: "undo";
	readonly sf: string;
	readonly id: string;
}

export interface TspSendEvent extends TspEventBase {
	readonly ev: "send";
	readonly sf: string;
	readonly id: string;
	readonly text: string;
}

export interface TspFocusEvent extends TspEventBase {
	readonly ev: "focus";
	readonly sf?: string;
	readonly id?: string;
	readonly focused?: boolean;
}

export interface TspVisibleEvent extends TspEventBase {
	readonly ev: "visible";
	readonly sf: string;
	readonly visible: boolean;
}

export interface TspCheckoutEvent extends TspEventBase {
	readonly ev: "checkout";
	readonly sf: string;
	readonly id: string;
	readonly value?: unknown;
	readonly values?: Record<string, unknown>;
}

export interface TspToggleEvent extends TspEventBase {
	readonly ev: "toggle";
	readonly sf: string;
	readonly id: string;
	readonly collapsed?: boolean;
	readonly open?: boolean;
	readonly key?: string;
	readonly item?: string;
}

export interface TspSelectEvent extends TspEventBase {
	readonly ev: "select";
	readonly sf: string;
	readonly id: string;
	readonly item: string;
	readonly values?: Record<string, unknown>;
}

export interface TspActivateEvent extends TspEventBase {
	readonly ev: "activate";
	readonly sf: string;
	readonly id: string;
	readonly item: string;
	readonly values?: Record<string, unknown>;
}

export interface TspChangeEvent extends TspEventBase {
	readonly ev: "change";
	readonly sf: string;
	readonly id: string;
	readonly value?: unknown;
	readonly item?: string;
	readonly checked?: boolean;
	readonly name?: string;
	readonly values?: Record<string, unknown>;
}

export interface TspActionEvent extends TspEventBase {
	readonly ev: "action";
	readonly sf: string;
	readonly id: string;
	readonly act: string;
	readonly value?: unknown;
	readonly item?: string;
	readonly checked?: boolean;
	readonly values?: Record<string, unknown>;
}

export type TspEvent =
	| TspAckEvent
	| TspResizeEvent
	| TspThemeEvent
	| TspMotionEvent
	| TspFeaturesEvent
	| TspGoneEvent
	| TspErrorEvent
	| TspEditEvent
	| TspUndoEvent
	| TspSendEvent
	| TspFocusEvent
	| TspVisibleEvent
	| TspCheckoutEvent
	| TspToggleEvent
	| TspSelectEvent
	| TspActivateEvent
	| TspChangeEvent
	| TspActionEvent
	| TspEventBase;

export interface TspRenderContext {
	readonly cols: number;
	readonly rows: number;
	readonly dark: boolean;
	readonly reduceMotion: boolean;
	readonly hour12: boolean;
	readonly capabilities: TspHelloCapabilities;
	/** Register binary bytes as a content-addressed TSP blob and return its SHA-256 id. */
	readonly registerBlob: (bytes: Uint8Array, mime?: string) => string;
}

/**
 * Optional semantic rendering hook for TUI components and extensions.
 * Returning `null` falls back to wrapping `render(width)` inside a `rows` node.
 */
export interface TspRenderable {
	renderTsp(context: TspRenderContext): TspNode | readonly TspNode[] | null;
	/** Optional TSP event handler for interactive components rendered natively via `renderTsp`. */
	handleTspEvent?(event: TspEvent): boolean;
	/** Optional node id to focus inside a rendered TSP overlay (e.g. a search input). */
	getTspFocusId?(): string | null;
}

export function isTspRenderable(value: unknown): value is TspRenderable {
	return (
		typeof value === "object" && value !== null && typeof (value as Partial<TspRenderable>).renderTsp === "function"
	);
}

export interface TspOpenSurfaceOptions {
	readonly id: string;
	readonly mode?: TspSurfaceMode;
	readonly title?: string;
	readonly role?: string;
	readonly adopt?: boolean;
	readonly listen?: boolean;
	readonly closable?: boolean;
	readonly chat?: boolean;
	readonly inline?: boolean;
	readonly font?: "sans" | "mono";
}

export interface TspStylesheetEntry {
	readonly name: string;
	readonly css: string;
}

export interface TspRegionDocument {
	readonly main?: readonly TspNode[];
	readonly dock?: readonly TspNode[];
	readonly layer?: readonly TspNode[];
	readonly focusId?: string | null;
	readonly settleIds?: readonly string[];
	/** Dynamic named stylesheets synced via `s` verb on every inline frame (absent names are removed with `css: ""`). */
	readonly stylesheets?: readonly TspStylesheetEntry[];
}
