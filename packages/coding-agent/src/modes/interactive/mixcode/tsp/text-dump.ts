/**
 * Lightweight plain-text serializer for native TSP overlay nodes (`picker`, `prefs`,
 * `overlay` sheets) so `mpi ctl dump-screen` stays readable when a native TSP overlay
 * is open without maintaining duplicate TUI components.
 */

import { stripTerminalSequences, type TspNode } from "@earendil-works/pi-tui";

const MAX_PICKER_VISIBLE_ITEMS = 40;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function cleanText(raw: string): string {
	return stripTerminalSequences(raw);
}

function readSpansText(spans: unknown): string {
	if (!Array.isArray(spans)) return "";
	const parts: string[] = [];
	for (const entry of spans) {
		const span = asRecord(entry);
		if (span && typeof span.t === "string") {
			parts.push(cleanText(span.t));
		}
	}
	return parts.join("");
}

function formatBadges(raw: unknown): string {
	if (!Array.isArray(raw) || raw.length === 0) return "";
	const labels: string[] = [];
	for (const entry of raw) {
		if (typeof entry === "string" && entry.trim()) {
			labels.push(`[${cleanText(entry.trim())}]`);
			continue;
		}
		const rec = asRecord(entry);
		const text = rec ? asString(rec.text) : undefined;
		if (text) labels.push(`[${cleanText(text)}]`);
	}
	return labels.join(" ");
}

function formatFacts(raw: unknown): string {
	const rec = asRecord(raw);
	if (!rec) return "";
	const parts: string[] = [];
	for (const [key, value] of Object.entries(rec)) {
		if (typeof value === "string" && value.trim()) {
			parts.push(`${key}:${cleanText(value.trim())}`);
		} else if (typeof value === "number") {
			parts.push(`${key}:${value}`);
		}
	}
	return parts.join(" ");
}

function formatPickerNode(node: TspNode): string[] {
	const p = node.p ?? {};
	const lines: string[] = [];
	const title = asString(p.title) ?? "Picker";
	const subtitle = asString(p.subtitle);
	lines.push(subtitle ? `[${cleanText(title)}] ${cleanText(subtitle)}` : `[${cleanText(title)}]`);

	const activeScope = asString(p.scope);
	if (Array.isArray(p.scopes) && p.scopes.length > 0) {
		const scopeLabels: string[] = [];
		for (const rawScope of p.scopes) {
			const scope = asRecord(rawScope);
			if (!scope) continue;
			const id = asString(scope.id);
			const label = asString(scope.label) ?? id;
			if (!label) continue;
			scopeLabels.push(id && id === activeScope ? `[${cleanText(label)}]` : cleanText(label));
		}
		if (scopeLabels.length > 0) {
			lines.push(`Scopes: ${scopeLabels.join(" | ")}`);
		}
	}

	const query = typeof p.query === "string" ? p.query : "";
	if (query.length > 0) {
		lines.push(`Query: ${cleanText(query)}`);
	}
	const status = asString(p.status);
	if (status) {
		lines.push(`Status: ${cleanText(status)}`);
	}

	const selectedId = asString(p.selected);
	const currentIds = new Set<string>();
	if (typeof p.current === "string") {
		currentIds.add(p.current);
	} else if (Array.isArray(p.current)) {
		for (const id of p.current) {
			if (typeof id === "string") currentIds.add(id);
		}
	}

	const rawItems = Array.isArray(p.items) ? p.items : [];
	if (rawItems.length === 0) {
		const emptyText = asString(p.empty) ?? "(no items)";
		lines.push(`  ${cleanText(emptyText)}`);
	} else {
		let start = 0;
		let end = rawItems.length;
		if (rawItems.length > MAX_PICKER_VISIBLE_ITEMS) {
			const selectedIdx = selectedId
				? rawItems.findIndex((item) => asString(asRecord(item)?.id) === selectedId)
				: -1;
			const anchor = selectedIdx >= 0 ? selectedIdx : 0;
			start = Math.max(0, Math.min(rawItems.length - MAX_PICKER_VISIBLE_ITEMS, anchor - 10));
			end = Math.min(rawItems.length, start + MAX_PICKER_VISIBLE_ITEMS);
		}
		if (start > 0) lines.push(`  ... (${start} earlier)`);
		for (let i = start; i < end; i++) {
			const item = asRecord(rawItems[i]);
			if (!item) continue;
			const id = asString(item.id);
			const label = asString(item.label) ?? asString(item.text) ?? id ?? "";
			const groupHeading = asString(item.group) ?? asString(item.heading);
			if (groupHeading && !id) {
				lines.push(`-- ${cleanText(groupHeading)} --`);
				continue;
			}
			const marker = id && id === selectedId ? ">" : " ";
			const check = typeof item.checked === "boolean" ? (item.checked ? "[x] " : "[ ] ") : "";
			const current = id && currentIds.has(id) ? " (current)" : "";
			const detail = asString(item.detail) ?? asString(item.description);
			const meta = asString(item.meta);
			const facts = formatFacts(item.facts);
			const badges = formatBadges(item.badges);
			const suffix = [detail ? `- ${cleanText(detail)}` : "", meta ? cleanText(meta) : "", facts, badges]
				.filter((part) => part.length > 0)
				.join(" ");
			lines.push(`${marker} ${check}${cleanText(label)}${current}${suffix ? `  ${suffix}` : ""}`);
		}
		if (end < rawItems.length) lines.push(`  ... (${rawItems.length - end} more)`);
	}

	if (node.c && node.c.length > 0) {
		const previewLines = formatChildren(node.c);
		if (previewLines.length > 0) {
			lines.push("--- Preview ---");
			lines.push(...previewLines);
		}
	}
	return lines;
}

function formatPrefsControl(rawControl: unknown, editingDraft: string | undefined): string {
	if (editingDraft !== undefined) return `[editing: ${cleanText(editingDraft)}]`;
	const control = asRecord(rawControl);
	if (!control) return "";
	const kind = asString(control.k);
	switch (kind) {
		case "switch":
			return control.on === true ? "on" : "off";
		case "choice":
		case "text":
			return cleanText(String(control.value ?? ""));
		case "action":
			return cleanText(asString(control.label) ?? "");
		default:
			return "";
	}
}

function formatPrefsNode(node: TspNode): string[] {
	const p = node.p ?? {};
	const lines: string[] = [];
	const title = asString(p.title) ?? "Settings";
	lines.push(`[${cleanText(title)}]`);

	const activePage = asString(p.page);
	if (Array.isArray(p.pages) && p.pages.length > 0) {
		const pageLabels: string[] = [];
		for (const rawPage of p.pages) {
			const page = asRecord(rawPage);
			if (!page) continue;
			const id = asString(page.id);
			const label = asString(page.label) ?? id;
			if (!label) continue;
			const changed = typeof page.changed === "number" && page.changed > 0 ? ` (${page.changed})` : "";
			const formatted = `${cleanText(label)}${changed}`;
			pageLabels.push(id && id === activePage ? `[${formatted}]` : formatted);
		}
		if (pageLabels.length > 0) lines.push(`Pages: ${pageLabels.join(" | ")}`);
	}

	const query = typeof p.query === "string" ? p.query : "";
	if (query.length > 0) lines.push(`Query: ${cleanText(query)}`);

	const focusId = asString(p.focus);
	const editing = asRecord(p.editing);
	const editingRowId = editing ? asString(editing.row) : undefined;
	const editingDraft = editing && typeof editing.draft === "string" ? editing.draft : undefined;

	const sections = Array.isArray(p.sections) ? p.sections : [];
	for (const rawSection of sections) {
		const section = asRecord(rawSection);
		if (!section) continue;
		const secTitle = asString(section.title);
		if (secTitle) lines.push(`-- ${cleanText(secTitle)} --`);
		const rows = Array.isArray(section.rows) ? section.rows : [];
		for (const rawRow of rows) {
			const row = asRecord(rawRow);
			if (!row) continue;
			const id = asString(row.id);
			const label = asString(row.label) ?? id ?? "";
			const marker = id && id === focusId ? ">" : " ";
			const changed = row.changed === true ? "*" : "";
			const value = formatPrefsControl(row.control, id && id === editingRowId ? editingDraft : undefined);
			const disabled = asString(row.disabled);
			const suffix = disabled ? ` (${cleanText(disabled)})` : "";
			lines.push(`${marker} ${changed}${cleanText(label)}${value ? `: ${value}` : ""}${suffix}`);
		}
	}
	return lines;
}

function formatOverlayNode(node: TspNode): string[] {
	const p = node.p ?? {};
	const lines: string[] = [];
	const head = asString(p.head) ?? asString(p.title);
	const meta = asString(p.meta);
	if (head) {
		lines.push(meta ? `[${cleanText(head)}] ${cleanText(meta)}` : `[${cleanText(head)}]`);
	}
	const endId = asString(p.end);
	const footId = asString(p.foot);
	const children = node.c ?? [];
	const bodyChildren: TspNode[] = [];
	let footNode: TspNode | undefined;
	for (const child of children) {
		if (endId && child.id === endId) continue;
		if (footId && child.id === footId) {
			footNode = child;
			continue;
		}
		bodyChildren.push(child);
	}
	lines.push(...formatChildren(bodyChildren));
	if (footNode) {
		lines.push(...formatTspNodeText(footNode));
	}
	return lines;
}

function formatChildren(children: readonly TspNode[]): string[] {
	const lines: string[] = [];
	for (const child of children) {
		lines.push(...formatTspNodeText(child));
	}
	return lines;
}

/** Serialize a TSP node tree into clean plain-text lines for `mpi ctl dump-screen`. */
export function formatTspNodeText(node: TspNode): string[] {
	const p = node.p ?? {};
	switch (node.k) {
		case "picker":
			return formatPickerNode(node);
		case "prefs":
			return formatPrefsNode(node);
		case "overlay":
			return formatOverlayNode(node);
		case "text": {
			const raw = typeof p.text === "string" ? cleanText(p.text) : readSpansText(p.spans);
			if (!raw.trim()) return [];
			return raw.split("\n");
		}
		case "md":
		case "code":
		case "ansi": {
			const raw = typeof p.text === "string" ? p.text : typeof p.code === "string" ? p.code : "";
			const cleaned = cleanText(raw);
			return cleaned.trim() ? cleaned.split("\n") : [];
		}
		case "editor":
		case "input": {
			const value = typeof p.text === "string" ? p.text : typeof p.value === "string" ? p.value : "";
			if (value.length > 0) return cleanText(value).split("\n");
			const placeholder = asString(p.placeholder);
			return placeholder ? [`(${cleanText(placeholder)})`] : [];
		}
		case "kv": {
			const items = Array.isArray(p.items) ? p.items : [];
			const lines: string[] = [];
			for (const entry of items) {
				const item = asRecord(entry);
				if (!item) continue;
				const k = asString(item.k) ?? asString(item.key);
				const v = typeof item.v === "string" ? item.v : typeof item.value === "string" ? item.value : undefined;
				if (k && v !== undefined) lines.push(`${cleanText(k)}: ${cleanText(v)}`);
				else if (v !== undefined) lines.push(cleanText(v));
			}
			return lines;
		}
		case "list": {
			const selectedId = asString(p.selected);
			const items = Array.isArray(p.items) ? p.items : [];
			const lines: string[] = [];
			for (const entry of items) {
				const item = asRecord(entry);
				if (!item) continue;
				const id = asString(item.id);
				const label = asString(item.label) ?? asString(item.text) ?? id ?? "";
				const desc = asString(item.desc) ?? asString(item.detail);
				const marker = id && id === selectedId ? ">" : " ";
				lines.push(`${marker} ${cleanText(label)}${desc ? ` - ${cleanText(desc)}` : ""}`);
			}
			return lines;
		}
		case "table": {
			const lines: string[] = [];
			const rows = Array.isArray(p.rows) ? p.rows : [];
			for (const entry of rows) {
				const row = asRecord(entry);
				const cells = Array.isArray(entry) ? entry : Array.isArray(row?.cells) ? row.cells : undefined;
				if (!cells) continue;
				const text = cells
					.map((cell) => {
						if (typeof cell === "string" || typeof cell === "number") return cleanText(String(cell));
						const rec = asRecord(cell);
						return rec ? cleanText(asString(rec.text) ?? asString(rec.label) ?? "") : "";
					})
					.filter((part) => part.length > 0)
					.join(" | ");
				if (text) lines.push(text);
			}
			return lines;
		}
		case "button": {
			const label = asString(p.text);
			if (!label) return [];
			const keys = Array.isArray(p.keys) ? p.keys.filter((k): k is string => typeof k === "string") : [];
			const keySuffix = keys.length > 0 ? ` (${keys.join("/")})` : "";
			return [`[${cleanText(label)}${keySuffix}]`];
		}
		case "badge": {
			const text = asString(p.text);
			return text ? [`[${cleanText(text)}]`] : [];
		}
		case "empty": {
			const parts = [asString(p.head), asString(p.text)].filter((s): s is string => Boolean(s));
			return parts.length > 0 ? [parts.map(cleanText).join(": ")] : [];
		}
		case "card":
		case "section": {
			const lines: string[] = [];
			const head = asString(p.head) ?? asString(p.title);
			if (head) lines.push(`-- ${cleanText(head)} --`);
			if (node.c) lines.push(...formatChildren(node.c));
			return lines;
		}
		case "row": {
			if (!node.c || node.c.length === 0) return [];
			const rendered = node.c.map((child) => formatTspNodeText(child)).filter((chunk) => chunk.length > 0);
			if (rendered.length === 0) return [];
			if (rendered.every((chunk) => chunk.length === 1)) {
				return [rendered.map((chunk) => chunk[0]!).join("  ")];
			}
			return rendered.flat();
		}
		case "spacer":
		case "icon":
		case "avatar":
		case "divider":
		case "spinner":
		case "meter":
			return [];
		default:
			return node.c ? formatChildren(node.c) : [];
	}
}
