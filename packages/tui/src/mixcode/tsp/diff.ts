/**
 * Incremental tree diffing for Tern Surface Protocol documents.
 *
 * Produces minimal atomic frame ops:
 * - Streaming text suffix growth emits `["text", id, "append", delta]`
 * - Shallow prop changes emit `["set", id, patch]` (with `null` for deletions)
 * - Child reorder/insert/delete emits `move`, `add`, `del`
 * - Cross-parent/region deletions always precede `add` ops so reparented IDs never collide
 */

import type { TspFrameOp, TspNode, TspNodeProps, TspRegionDocument } from "./types.ts";

/** Node kinds whose primary text lives in `p.text` and supports `text` ops. */
const TEXT_KINDS = new Set(["text", "md", "doc", "code", "ansi", "math", "editor", "input", "shimmer", "el"]);

const REGION_IDS = ["main", "dock", "layer"] as const;
type RegionId = (typeof REGION_IDS)[number];

const EMPTY_NODES: readonly TspNode[] = [];

/**
 * Memoize normalized immutable nodes by identity so cached projector subtrees
 * skip per-frame cloning and short-circuit `existing === next` during diff.
 */
const normalizedNodeCache = new WeakMap<TspNode, TspNode>();

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false;
		}
		return true;
	}
	const aObj = a as Record<string, unknown>;
	const bObj = b as Record<string, unknown>;
	const aKeys = Object.keys(aObj);
	const bKeys = Object.keys(bObj);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (!Object.hasOwn(bObj, key)) return false;
		if (!deepEqual(aObj[key], bObj[key])) return false;
	}
	return true;
}

function normalizeNode(node: TspNode): TspNode {
	const cached = normalizedNodeCache.get(node);
	if (cached) return cached;

	let nextProps: TspNodeProps | undefined = node.p;
	if (node.p) {
		let hasAny = false;
		let hasUndefined = false;
		for (const key in node.p) {
			if (!Object.hasOwn(node.p, key)) continue;
			if (node.p[key] === undefined) hasUndefined = true;
			else hasAny = true;
		}
		if (!hasAny) {
			nextProps = undefined;
		} else if (hasUndefined) {
			const cleaned: TspNodeProps = {};
			for (const key in node.p) {
				if (!Object.hasOwn(node.p, key)) continue;
				const value = node.p[key];
				if (value !== undefined) cleaned[key] = value;
			}
			nextProps = cleaned;
		}
	}

	let nextChildren: readonly TspNode[] | undefined = node.c;
	if (node.c) {
		const len = node.c.length;
		if (len === 0) {
			nextChildren = undefined;
		} else if (len === 1) {
			const orig = node.c[0]!;
			const norm = normalizeNode(orig);
			if (norm !== orig) nextChildren = [norm];
		} else {
			const seen = new Set<string>();
			let changed = false;
			let deduped: TspNode[] | undefined;
			for (let i = 0; i < len; i++) {
				const child = node.c[i]!;
				if (seen.has(child.id)) {
					if (!changed) {
						changed = true;
						deduped = node.c.slice(0, i);
					}
					continue;
				}
				seen.add(child.id);
				const norm = normalizeNode(child);
				if (norm !== child && !changed) {
					changed = true;
					deduped = node.c.slice(0, i);
				}
				if (changed) deduped!.push(norm);
			}
			if (changed) {
				nextChildren = deduped!.length > 0 ? deduped : undefined;
			}
		}
	}

	const result: TspNode =
		nextProps === node.p && nextChildren === node.c
			? node
			: {
					id: node.id,
					k: node.k,
					...(nextProps !== undefined ? { p: nextProps } : {}),
					...(nextChildren !== undefined ? { c: nextChildren } : {}),
				};
	normalizedNodeCache.set(node, result);
	if (result !== node) normalizedNodeCache.set(result, result);
	return result;
}

function normalizeSiblings(nodes: readonly TspNode[]): readonly TspNode[] {
	const len = nodes.length;
	if (len === 0) return EMPTY_NODES;
	if (len === 1) {
		const orig = nodes[0]!;
		const norm = normalizeNode(orig);
		return norm === orig ? nodes : [norm];
	}
	const seen = new Set<string>();
	let changed = false;
	let out: TspNode[] | undefined;
	for (let i = 0; i < len; i++) {
		const node = nodes[i]!;
		if (seen.has(node.id)) {
			if (!changed) {
				changed = true;
				out = nodes.slice(0, i);
			}
			continue;
		}
		seen.add(node.id);
		const norm = normalizeNode(node);
		if (norm !== node && !changed) {
			changed = true;
			out = nodes.slice(0, i);
		}
		if (changed) out!.push(norm);
	}
	return changed ? out! : nodes;
}

function collectSubtreeIds(node: TspNode, out: Set<string>): void {
	out.add(node.id);
	if (node.c) {
		for (const child of node.c) {
			collectSubtreeIds(child, out);
		}
	}
}

function diffProps(prev: TspNode, next: TspNode, ops: TspFrameOp[]): boolean {
	const prevProps = prev.p ?? {};
	const nextProps = next.p ?? {};
	const isTextKind = TEXT_KINDS.has(next.k);

	let mutated = false;
	let textOpHandled = false;
	if (isTextKind) {
		const prevText = typeof prevProps.text === "string" ? prevProps.text : undefined;
		const nextText = typeof nextProps.text === "string" ? nextProps.text : undefined;
		if (prevText !== nextText && nextText !== undefined) {
			if (prevText !== undefined && nextText.startsWith(prevText) && nextText.length > prevText.length) {
				ops.push(["text", next.id, "append", nextText.slice(prevText.length)]);
				textOpHandled = true;
				mutated = true;
			} else {
				ops.push(["text", next.id, "replace", nextText]);
				textOpHandled = true;
				mutated = true;
			}
		}
	}

	const patch: TspNodeProps = {};
	let hasPatch = false;

	for (const key of Object.keys(nextProps)) {
		if (textOpHandled && key === "text") continue;
		const nextVal = nextProps[key];
		if (nextVal === undefined) continue;
		if (!deepEqual(prevProps[key], nextVal)) {
			patch[key] = nextVal;
			hasPatch = true;
		}
	}

	for (const key of Object.keys(prevProps)) {
		if (textOpHandled && key === "text") continue;
		if (prevProps[key] === undefined) continue;
		if (nextProps[key] === undefined) {
			patch[key] = null;
			hasPatch = true;
		}
	}

	if (hasPatch) {
		ops.push(["set", next.id, patch]);
		mutated = true;
	}

	return mutated;
}

interface DiffPassState {
	readonly delOps: TspFrameOp[];
	readonly bodyOps: TspFrameOp[];
	readonly deletedIds: Set<string>;
	readonly mutatedIds: Set<string>;
}

function diffNode(prev: TspNode, next: TspNode, state: DiffPassState): boolean {
	if (prev === next) return false;
	const propsChanged = diffProps(prev, next, state.bodyOps);
	const childrenChanged = diffChildren(next.id, prev.c ?? EMPTY_NODES, next.c ?? EMPTY_NODES, state);
	if (!propsChanged && !childrenChanged) return false;
	state.mutatedIds.add(next.id);
	return true;
}

// Streaming usually changes only the last block. Matching the previous normalized
// order proves IDs are unique without rebuilding the sibling maps or deduplication set.
function diffStableRegion(
	region: RegionId,
	prev: readonly TspNode[],
	raw: readonly TspNode[] | undefined,
	next: readonly TspNode[],
	state: DiffPassState,
): readonly TspNode[] | undefined {
	if (prev.length !== next.length) return undefined;
	// Deduplication can shift raw indices. Only reuse raw references when they still align.
	const source = raw?.length === prev.length ? raw : prev;
	let first = 0;
	while (first < next.length && source[first] === next[first]) first++;
	if (first === next.length) return prev;
	// Validate the entire suffix before emitting ops: a later move needs the structural diff.
	for (let i = first; i < next.length; i++) {
		if (prev[i]!.id !== next[i]!.id || prev[i]!.k !== next[i]!.k) return undefined;
	}
	let normalized = source === prev ? undefined : prev.slice();
	for (let i = first; i < next.length; i++) {
		const node = next[i]!;
		if (source[i] === node) continue;
		const clean = normalizeNode(node);
		if (clean !== node) normalized ??= next.slice();
		if (normalized) normalized[i] = clean;
		if (diffNode(prev[i]!, clean, state)) state.mutatedIds.add(region);
	}
	return normalized ?? next;
}

/**
 * Diff children under `parentId`. Deletions are pushed into `state.delOps` so all
 * removals across all parents/regions execute before any `add`/`move`/`set` op.
 * Returns true if any structural or descendant mutation occurred under `parentId`.
 */
function diffChildren(
	parentId: string,
	prevChildren: readonly TspNode[],
	nextChildren: readonly TspNode[],
	state: DiffPassState,
): boolean {
	if (prevChildren === nextChildren) return false;
	if (prevChildren.length === 0 && nextChildren.length === 0) return false;

	const nextById = new Map<string, TspNode>();
	for (const child of nextChildren) {
		nextById.set(child.id, child);
	}

	const survivingIds: string[] = [];
	const survivingPrev = new Map<string, TspNode>();
	let mutated = false;

	for (const child of prevChildren) {
		const next = nextById.get(child.id);
		if (!next || next.k !== child.k) {
			// Delete removed nodes or nodes whose kind changed before re-adding.
			state.delOps.push(["del", child.id]);
			collectSubtreeIds(child, state.deletedIds);
			mutated = true;
		} else {
			survivingIds.push(child.id);
			survivingPrev.set(child.id, child);
		}
	}

	// Check in O(n) whether surviving siblings kept their relative order; when they did,
	// no `move` ops are needed and insertions walk backwards in O(n) without index searches.
	let inOrder = true;
	let survIdx = 0;
	for (let i = 0; i < nextChildren.length; i++) {
		const id = nextChildren[i]!.id;
		if (survivingPrev.has(id)) {
			if (survivingIds[survIdx] !== id) {
				inOrder = false;
				break;
			}
			survIdx++;
		}
	}

	if (inOrder) {
		for (let i = nextChildren.length - 1; i >= 0; i--) {
			const next = nextChildren[i]!;
			if (!survivingPrev.has(next.id)) {
				const beforeId = i + 1 < nextChildren.length ? nextChildren[i + 1]!.id : null;
				state.bodyOps.push(["add", next.id, parentId, beforeId, next]);
				mutated = true;
			}
		}
	} else {
		// Reordered siblings: maintain O(1) linked pointers so moves and inserts stay O(n).
		const prevOf = new Map<string, string | null>();
		const nextOf = new Map<string, string | null>();
		for (let i = 0; i < survivingIds.length; i++) {
			const id = survivingIds[i]!;
			prevOf.set(id, i > 0 ? survivingIds[i - 1]! : null);
			nextOf.set(id, i + 1 < survivingIds.length ? survivingIds[i + 1]! : null);
		}
		let tailId: string | null = survivingIds.length > 0 ? survivingIds[survivingIds.length - 1]! : null;

		const unlink = (id: string): void => {
			const prev = prevOf.get(id) ?? null;
			const next = nextOf.get(id) ?? null;
			if (prev !== null) nextOf.set(prev, next);
			if (next !== null) prevOf.set(next, prev);
			else tailId = prev;
			prevOf.delete(id);
			nextOf.delete(id);
		};

		const insertBefore = (id: string, beforeId: string | null): void => {
			if (beforeId === null || !prevOf.has(beforeId)) {
				prevOf.set(id, tailId);
				nextOf.set(id, null);
				if (tailId !== null) nextOf.set(tailId, id);
				tailId = id;
				return;
			}
			const prev = prevOf.get(beforeId) ?? null;
			prevOf.set(id, prev);
			nextOf.set(id, beforeId);
			if (prev !== null) nextOf.set(prev, id);
			prevOf.set(beforeId, id);
		};

		for (let i = nextChildren.length - 1; i >= 0; i--) {
			const next = nextChildren[i]!;
			const beforeId = i + 1 < nextChildren.length ? nextChildren[i + 1]!.id : null;
			if (!survivingPrev.has(next.id)) {
				state.bodyOps.push(["add", next.id, parentId, beforeId, next]);
				insertBefore(next.id, beforeId);
				mutated = true;
			} else if ((nextOf.get(next.id) ?? null) !== beforeId) {
				state.bodyOps.push(["move", next.id, parentId, beforeId]);
				unlink(next.id);
				insertBefore(next.id, beforeId);
				mutated = true;
			}
		}
	}

	// Recursively diff surviving nodes in forward order; identical cached nodes skip in O(1).
	for (const next of nextChildren) {
		const existing = survivingPrev.get(next.id);
		if (existing && diffNode(existing, next, state)) mutated = true;
	}

	if (mutated) {
		state.mutatedIds.add(parentId);
	}
	return mutated;
}

function pruneGoneNodes(
	nodes: readonly TspNode[],
	goneSet: ReadonlySet<string>,
): {
	readonly nodes: TspNode[];
	readonly removedIds: Set<string>;
	readonly mutatedAncestors: Set<string>;
} {
	const kept: TspNode[] = [];
	const removedIds = new Set<string>();
	const mutatedAncestors = new Set<string>();
	for (const node of nodes) {
		if (goneSet.has(node.id)) {
			collectSubtreeIds(node, removedIds);
			continue;
		}
		if (node.c && node.c.length > 0) {
			const nested = pruneGoneNodes(node.c, goneSet);
			for (const id of nested.removedIds) removedIds.add(id);
			for (const id of nested.mutatedAncestors) mutatedAncestors.add(id);
			if (nested.removedIds.size > 0) {
				mutatedAncestors.add(node.id);
				kept.push({ ...node, c: nested.nodes.length > 0 ? nested.nodes : undefined });
				continue;
			}
		}
		kept.push(node);
	}
	return { nodes: kept, removedIds, mutatedAncestors };
}

export class TspDocumentDiffer {
	private readonly surfaceId: string;
	private mountedRegions = new Set<RegionId>();
	private regionChildren = new Map<RegionId, readonly TspNode[]>();
	private regionRawInput = new Map<RegionId, readonly TspNode[]>();
	private lastFocusId: string | null | undefined = undefined;
	private settledIds = new Set<string>();
	private lastSettleIds: readonly string[] | undefined = undefined;

	constructor(surfaceId: string) {
		this.surfaceId = surfaceId;
	}

	reset(): void {
		this.mountedRegions.clear();
		this.regionChildren.clear();
		this.regionRawInput.clear();
		this.lastFocusId = undefined;
		this.settledIds.clear();
		this.lastSettleIds = undefined;
	}

	/** Drop tracked state for nodes (and descendants) Tern evicted via `gone`. */
	markGone(ids: readonly string[]): void {
		const goneSet = new Set(ids);
		this.lastSettleIds = undefined;
		for (const id of goneSet) {
			this.settledIds.delete(id);
		}
		if (this.lastFocusId && goneSet.has(this.lastFocusId)) {
			this.lastFocusId = undefined;
		}
		for (const region of REGION_IDS) {
			const existing = this.regionChildren.get(region);
			if (goneSet.has(region)) {
				if (existing) {
					const removedIds = new Set<string>();
					for (const child of existing) collectSubtreeIds(child, removedIds);
					for (const removedId of removedIds) {
						this.settledIds.delete(removedId);
						if (this.lastFocusId === removedId) {
							this.lastFocusId = undefined;
						}
					}
				}
				this.mountedRegions.delete(region);
				this.regionChildren.delete(region);
				this.regionRawInput.delete(region);
				continue;
			}
			if (!existing) continue;
			const pruned = pruneGoneNodes(existing, goneSet);
			for (const removedId of pruned.removedIds) {
				this.settledIds.delete(removedId);
				if (this.lastFocusId === removedId) {
					this.lastFocusId = undefined;
				}
			}
			for (const ancestorId of pruned.mutatedAncestors) {
				this.settledIds.delete(ancestorId);
			}
			if (pruned.removedIds.size > 0) {
				this.regionRawInput.delete(region);
			}
			this.regionChildren.set(region, pruned.nodes);
		}
	}

	diff(next: TspRegionDocument): TspFrameOp[] {
		const state: DiffPassState = {
			delOps: [],
			bodyOps: [],
			deletedIds: new Set<string>(),
			mutatedIds: new Set<string>(),
		};
		const regions: Array<readonly [RegionId, readonly TspNode[] | undefined]> = [
			["main", next.main],
			["dock", next.dock],
			["layer", next.layer],
		];

		for (const [regionId, children] of regions) {
			if (children === undefined) {
				if (this.mountedRegions.has(regionId)) {
					state.delOps.push(["del", regionId]);
					state.deletedIds.add(regionId);
					const prev = this.regionChildren.get(regionId);
					if (prev) {
						for (const child of prev) collectSubtreeIds(child, state.deletedIds);
					}
					this.mountedRegions.delete(regionId);
					this.regionChildren.delete(regionId);
					this.regionRawInput.delete(regionId);
				}
				continue;
			}

			// Skip normalization and diffing altogether when a projector returns the exact cached array.
			const raw = this.regionRawInput.get(regionId);
			if (raw === children) continue;

			const prev = this.regionChildren.get(regionId);
			const stable = prev && diffStableRegion(regionId, prev, raw, children, state);
			const normalizedChildren = stable ?? normalizeSiblings(children);
			if (!prev) {
				state.bodyOps.push([
					"add",
					regionId,
					this.surfaceId,
					null,
					{
						id: regionId,
						k: "col",
						...(normalizedChildren.length > 0 ? { c: normalizedChildren } : {}),
					},
				]);
				this.mountedRegions.add(regionId);
			} else if (!stable) {
				diffChildren(regionId, prev, normalizedChildren, state);
			}
			this.regionChildren.set(regionId, normalizedChildren);
			this.regionRawInput.set(regionId, children);
		}

		// Clear settled and focus state for any deleted or mutated nodes so Tern's
		// auto-unsettle semantics stay in sync and `settle` is re-emitted when needed.
		let needsSettle = next.settleIds !== this.lastSettleIds;
		for (const id of state.deletedIds) {
			if (this.settledIds.delete(id)) needsSettle = true;
			if (this.lastFocusId === id) {
				this.lastFocusId = undefined;
			}
		}
		for (const id of state.mutatedIds) {
			if (this.settledIds.delete(id)) needsSettle = true;
		}

		const ops: TspFrameOp[] = [...state.delOps, ...state.bodyOps];

		if (next.settleIds) {
			if (needsSettle) {
				for (const id of next.settleIds) {
					if (!this.settledIds.has(id)) {
						this.settledIds.add(id);
						ops.push(["settle", id]);
					}
				}
				this.lastSettleIds = next.settleIds;
			}
		} else {
			this.lastSettleIds = undefined;
		}

		if (next.focusId !== undefined && next.focusId !== this.lastFocusId) {
			this.lastFocusId = next.focusId;
			ops.push(["focus", next.focusId]);
		}

		return ops;
	}
}
