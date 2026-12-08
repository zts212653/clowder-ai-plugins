import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { writeEvidenceItems } from "@clowder-ai/plugin-memory-contract/index-writes";
import {
	type MemoryGlobalRebuildResult,
	type MemoryIndexDocument,
	memoryGlobalRebuildRequest,
} from "@clowder-ai/plugin-memory-contract/maintenance";
import type Database from "better-sqlite3";
import { ContradictionDetector } from "../governance/f163-contradiction-detector.js";
import { freezeFlags } from "../governance/f163-types.js";
import type { MemoryHostPorts } from "../host-port.js";
import {
	type FrontmatterPair,
	readFrontmatterPairs,
	readMarkdownFrontmatter,
} from "../indexer/markdown-frontmatter.js";
import { maintainIndexDocuments } from "./index-documents.js";
import { SearchOperations } from "./search.js";

type EvidenceItem = Omit<MemoryIndexDocument, "authority">;
type EvidenceKind = EvidenceItem["kind"];

/** Memory type → EvidenceKind mapping */
const MEMORY_KIND_MAP: Record<string, EvidenceKind> = {
	feedback: "lesson",
	project: "plan",
	reference: "plan",
	user: "lesson",
};

interface GlobalIndexConfig {
	ownerUserId: string;
	skillsRoot: string;
	memoryRoot: string;
	distilledRoot: string;
	openGlobal(): Database.Database;
	openPersonal?(): Database.Database | undefined;
}

export function createGlobalKnowledgeRebuild(
	storage: { runWrite<T>(work: () => T | Promise<T>): Promise<T> },
	source: Pick<MemoryHostPorts["memorySource"], "caller" | "assertCurrent">,
	config: GlobalIndexConfig,
) {
	const scanner = new GlobalKnowledgeScanner(config);
	let inFlight: Promise<MemoryGlobalRebuildResult> | null = null;
	return async (value: unknown): Promise<MemoryGlobalRebuildResult> => {
		memoryGlobalRebuildRequest.parse(value);
		const caller = await source.caller();
		if (caller.viewer.type !== "user" || caller.userId !== config.ownerUserId)
			throw new Error("global_knowledge_owner_required");
		await source.assertCurrent();
		if (inFlight) return inFlight;
		const work = storage
			.runWrite(() => scanner.rebuild(() => source.assertCurrent()))
			.finally(() => {
				if (inFlight === work) inFlight = null;
			});
		inFlight = work;
		return work;
	};
}

class GlobalKnowledgeScanner {
	constructor(private readonly config: GlobalIndexConfig) {}

	async rebuild(
		assertCurrent: () => Promise<void>,
	): Promise<MemoryGlobalRebuildResult> {
		const start = Date.now();
		await assertCurrent();
		const { openGlobal, openPersonal } = this.config;
		const memories = await this.discoverMemories();
		const distilled = await this.discoverDistilledTruths();
		const skills = await this.discoverSkills();
		const items = [
			...(skills ?? []),
			...(memories?.global ?? []),
			...(distilled ?? []),
		];
		const personal = memories?.personal ?? [];
		let purgedFromGlobal = 0;
		let reLayeredPrivate = 0;

		await assertCurrent();
		if (skills || memories || distilled) {
			const global = openGlobal();
			const existing = projectionAnchors(global);
			const managed = existing.filter(
				(anchor) =>
					(skills &&
						(anchor.startsWith("global:skill/") ||
							anchor.startsWith("global:ref/"))) ||
					(memories && anchor.startsWith("global:memory/")) ||
					(distilled && anchor.startsWith("distilled:")),
			);
			const personalGlobalAnchors = new Set(
				personal.map((entry) => entry.globalAnchor),
			);
			const removed = await replaceProjection(
				global,
				managed,
				items,
				assertCurrent,
			);
			purgedFromGlobal = removed.filter((anchor) =>
				personalGlobalAnchors.has(anchor),
			).length;
		}

		// Once a private label is observed, the shared copy is gone before the optional local projection.
		const privateStore = memories ? openPersonal?.() : undefined;
		if (privateStore) {
			const owned = projectionAnchors(privateStore).filter((anchor) =>
				anchor.startsWith("domain:personal-memory/"),
			);
			await replaceProjection(
				privateStore,
				owned,
				personal.map((entry) => entry.item),
				assertCurrent,
			);
			reLayeredPrivate = personal.length;
		}

		return {
			docsIndexed: items.length,
			docsSkipped: personal.length,
			durationMs: Date.now() - start,
			privacyAudit: {
				personalSources: personal.length,
				purgedFromGlobal,
				reLayeredPrivate,
			},
		};
	}

	// ── Skills discovery ──────────────────────────────────────────────

	private async discoverSkills(): Promise<EvidenceItem[] | null> {
		const root = await readScanRoot(this.config.skillsRoot);
		if (!root) return null;
		const items: EvidenceItem[] = [];

		for (const entry of await readdir(root, { withFileTypes: true })) {
			if (entry.name === "refs") {
				items.push(
					...(await this.indexDir(
						root,
						join(root, "refs"),
						"decision",
						"global:ref",
					)),
				);
				continue;
			}
			if (!entry.isDirectory()) continue;

			const skillPath = await readScanRoot(join(root, entry.name, "SKILL.md"));
			if (!skillPath) continue;
			const source = assertScopedSource(root, skillPath);
			const content = await readFile(source, "utf-8");
			const fm = readFrontmatter(content)?.data;
			items.push({
				anchor: `global:skill/${entry.name}`,
				kind: "plan",
				status: "active",
				title: text(fm?.name) ?? entry.name,
				summary: text(fm?.description) ?? content.slice(0, 300),
				updatedAt: (await stat(source)).mtime.toISOString(),
			});
		}
		return items;
	}

	// ── Memory discovery ──────────────────────────────────────────────

	private async discoverMemories(): Promise<{
		global: EvidenceItem[];
		personal: Array<{ globalAnchor: string; item: EvidenceItem }>;
	} | null> {
		const root = await readScanRoot(this.config.memoryRoot);
		if (!root) return null;
		const global: EvidenceItem[] = [];
		const personal: Array<{ globalAnchor: string; item: EvidenceItem }> = [];

		const projects = (await readdir(root, { withFileTypes: true })).filter(
			(entry) => entry.isDirectory(),
		);
		for (const project of projects) {
			const memDir = await readScanRoot(join(root, project.name, "memory"));
			if (!memDir) continue;
			const slug = extractProjectSlug(project.name);
			const scopedDir = assertScopedSource(root, memDir);
			const memories = (await readdir(scopedDir)).filter(
				(file) => file.endsWith(".md") && file !== "MEMORY.md",
			);
			for (const file of memories) {
				const filePath = await resolveScopedSource(root, join(scopedDir, file));
				const content = await readFile(filePath, "utf-8");
				const header = readFrontmatter(content);
				const fm = header?.data;
				const stem = file.replace(/\.md$/, "");
				const memType = text(fm?.type) ?? "reference";
				const kind = MEMORY_KIND_MAP[memType] ?? "lesson";

				const globalAnchor = `global:memory/${slug}/${stem}`;
				const baseItem: Omit<EvidenceItem, "anchor"> = {
					kind,
					status: "active",
					title: text(fm?.name) ?? extractTitle(content) ?? stem,
					summary: text(fm?.description) ?? content.slice(0, 300),
					updatedAt: (await stat(filePath)).mtime.toISOString(),
				};

				if (isPersonalMemorySource(stem, header)) {
					personal.push({
						globalAnchor,
						item: {
							anchor: `domain:personal-memory/${slug}/${stem}`,
							...baseItem,
						},
					});
				} else {
					global.push({ anchor: globalAnchor, ...baseItem });
				}
			}
		}
		return { global, personal };
	}

	// ── Distilled truths discovery (F152 Phase C) ─────────────────────

	private async discoverDistilledTruths(): Promise<EvidenceItem[] | null> {
		const root = await readScanRoot(this.config.distilledRoot);
		if (!root) return null;
		const items: EvidenceItem[] = [];

		for (const file of await readdir(root)) {
			if (!file.endsWith(".md")) continue;
			const filePath = await resolveScopedSource(root, join(root, file));
			const content = await readFile(filePath, "utf-8");
			const frontmatter = readFrontmatter(content);

			// Only include files with type: distilled frontmatter
			if (!frontmatter || text(frontmatter.data.type) !== "distilled") continue;
			const fm = frontmatter.data;

			const distilledId = text(fm.candidate_id) ?? file.replace(/\.md$/, "");
			const title = extractTitle(content) ?? distilledId;
			const kind = (MEMORY_KIND_MAP[text(fm.kind) ?? ""] ??
				text(fm.kind) ??
				"lesson") as EvidenceKind;

			// Extract summary: everything after frontmatter + title
			const afterFm = frontmatter.body.trim();
			const lines = afterFm.split("\n");
			const titleIdx = lines.findIndex((l) => l.startsWith("# "));
			const summary =
				titleIdx >= 0
					? lines
							.slice(titleIdx + 1)
							.join("\n")
							.trim()
					: afterFm;

			const keywords = keywordList(fm.keywords);

			items.push({
				anchor: `distilled:${distilledId}`,
				kind,
				status: "active",
				title,
				summary: summary || content.slice(0, 300),
				keywords,
				updatedAt: (await stat(filePath)).mtime.toISOString(),
			});
		}
		return items;
	}

	// ── Helpers ────────────────────────────────────────────────────────

	private async indexDir(
		root: string,
		dirPath: string,
		kind: EvidenceKind,
		anchorPrefix: string,
	): Promise<EvidenceItem[]> {
		const items: EvidenceItem[] = [];

		const scopedDir = await resolveScopedSource(root, dirPath);
		for (const file of await readdir(scopedDir)) {
			if (!file.endsWith(".md")) continue;
			const filePath = await resolveScopedSource(root, join(scopedDir, file));
			const content = await readFile(filePath, "utf-8");
			const fm = readFrontmatter(content)?.data;
			const stem = file.replace(/\.md$/, "");

			items.push({
				anchor: `${anchorPrefix}/${stem}`,
				kind,
				status: "active",
				title: text(fm?.name) ?? extractTitle(content) ?? stem,
				summary: text(fm?.description) ?? content.slice(0, 300),
				updatedAt: (await stat(filePath)).mtime.toISOString(),
			});
		}
		return items;
	}
}

async function readScanRoot(path: string): Promise<string | null> {
	try {
		return await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function resolveScopedSource(
	root: string,
	path: string,
): Promise<string> {
	return assertScopedSource(root, await realpath(path));
}

function assertScopedSource(root: string, source: string): string {
	const scope = relative(root, source);
	if (scope === ".." || scope.startsWith(".." + sep) || isAbsolute(scope)) {
		throw new Error("global_knowledge_source_outside_root");
	}
	return source;
}

function projectionAnchors(db: Database.Database): string[] {
	return db
		.prepare<[], string>(`
    SELECT anchor FROM evidence_docs
    WHERE collection_id IS NULL AND world_id IS NULL AND pack_id IS NULL
  `)
		.pluck()
		.all();
}

async function replaceProjection(
	db: Database.Database,
	ownedAnchors: string[],
	items: EvidenceItem[],
	assertCurrent: () => Promise<void>,
) {
	const fresh = new Set(items.map((item) => item.anchor));
	const removed = ownedAnchors.filter((anchor) => !fresh.has(anchor));
	await assertCurrent();
	if (removed.length)
		maintainIndexDocuments(db, { kind: "remove", anchors: removed });
	if (!items.length) return removed;

	if (freezeFlags().contradictionDetection !== "off") {
		const search = new SearchOperations(db, undefined, assertCurrent);
		const detector = new ContradictionDetector({
			search: async (query, kind) =>
				(await search.query({ query, options: { limit: 10 } }, kind)).hits,
		});
		for (const item of items) {
			const conflicts = (await detector.check(item)).filter(
				(hit) => hit.anchor !== item.anchor,
			);
			if (conflicts.length)
				item.contradicts = conflicts.map((hit) => hit.anchor);
		}
	}
	await assertCurrent();
	writeEvidenceItems(
		db,
		items.map((item) => ({ ...item, authority: "observed" })),
	);
	maintainIndexDocuments(db, {
		kind: "mentions",
		anchors: items.map((item) => item.anchor),
	});
	return removed;
}

/**
 * Header fields that make a memory personal. A field counts when it declares the marker — as its
 * value, or as an item of a flat list — and also when its value has any other shape (a map, a
 * nested or self-referencing list): an uninterpretable privacy declaration stays personal. The
 * shape is read before any comparison and nothing recurses, so no value can stop the rebuild.
 */
const PERSONAL_MARKERS = [
	["type", "user"],
	["scope", "personal"],
	["sensitivity", "private"],
] as const;
const PERSONAL_MARKER_BY_FIELD = new Map<string, string>(PERSONAL_MARKERS);

function isPersonalMemorySource(
	stem: string,
	header: FrontmatterReading | null,
): boolean {
	return (
		header?.declaresPersonal === true ||
		/^user_/i.test(stem) ||
		stem.toLowerCase() === "s8_hourly_log"
	);
}

/** One privacy field's value against its marker; an empty value declares nothing. */
function declaresPrivacy(value: unknown, marker: string): boolean {
	if (value === null || value === undefined || value === "") return false;
	const items = (Array.isArray(value) ? value : [value]).map(text);
	return items.some(
		(item) => item === undefined || item.toLowerCase() === marker,
	);
}

/**
 * In a header YAML rejects as a whole, a privacy field anywhere in what the parser recovered
 * counts like a parsed one, and an unresolved value (e.g. an alias without its anchor) counts
 * too. A broken header without such a field stays shared.
 */
function declaresPersonalPair({
	key,
	value,
	resolved,
}: FrontmatterPair): boolean {
	const marker = PERSONAL_MARKER_BY_FIELD.get(key);
	if (marker === undefined) return false;
	return !resolved || declaresPrivacy(value, marker);
}

// ── Pure utility functions ──────────────────────────────────────────

type Frontmatter = Record<string, unknown>;

interface FrontmatterReading {
	data: Frontmatter;
	body: string;
	declaresPersonal: boolean;
}

/**
 * The header read as standard YAML (LF/CRLF, quotes, lists, comments). When YAML rejects it as a
 * whole — e.g. an unquoted `note: a: b` — the same parser still reads every pair in the whole
 * document's context (readFrontmatterPairs): fields written at the start of a line feed the
 * title and summary, and any privacy field counts (declaresPersonalPair). No header: null.
 */
function readFrontmatter(content: string): FrontmatterReading | null {
	const header = readMarkdownFrontmatter(content);
	if (header.status === "missing") return null;
	if (header.status === "parsed") {
		const data = header.data;
		const declaresPersonal = PERSONAL_MARKERS.some(([field, marker]) =>
			declaresPrivacy(data[field], marker),
		);
		return { data, body: header.body, declaresPersonal };
	}
	const pairs = readFrontmatterPairs(header.yaml);
	return {
		data: lineStartFields(pairs),
		body: header.body,
		declaresPersonal: pairs.some(declaresPersonalPair),
	};
}

/** The first readable value of each field written at the start of a line. */
function lineStartFields(pairs: readonly FrontmatterPair[]): Frontmatter {
	const seen = new Set<string>();
	const fields = pairs.filter(
		(pair) =>
			pair.atLineStart &&
			pair.resolved &&
			!seen.has(pair.key) &&
			seen.add(pair.key),
	);
	return Object.fromEntries(fields.map((pair) => [pair.key, pair.value]));
}

/** A scalar header value as text; lists, maps and empty values are not. */
function text(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	return typeof value === "number" || typeof value === "boolean"
		? String(value)
		: undefined;
}

/** `keywords: [a, b]` as a YAML list; a quoted `"[a, b]"` string is split the same way. */
function keywordList(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		const keywords = value
			.map(text)
			.filter((keyword): keyword is string => keyword !== undefined);
		return keywords.length > 0 ? keywords : undefined;
	}
	const listed =
		typeof value === "string" ? value.match(/\[(.+)]/)?.[1] : undefined;
	return listed?.split(",").map((s) => s.trim());
}

/** Extract first markdown heading as title */
function extractTitle(content: string): string | null {
	const m = content.match(/^#+\s+(.+)$/m);
	return m?.[1]?.trim() ?? null;
}

/** Extract project slug from encoded dir name like "-Users-you-projects-relay-station-cat-cafe" */
function extractProjectSlug(dirName: string): string {
	// Use full dir name (strip leading dash) — guaranteed unique since it's an encoded full path
	return dirName.replace(/^-+/, "") || dirName;
}
