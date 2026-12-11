import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as yieldToIo } from "node:timers/promises";
import type { MemoryIndexDocumentsMaintain } from "@clowder-ai/plugin-memory-contract/maintenance";
import type { PublishedIndexProjection } from "@clowder-ai/plugin-memory-contract/proposals";
import { pathToAuthority } from "../governance/f163-types.js";
import type { MemoryHostPorts } from "../host-port.js";
import type { openMemoryStorage } from "../open-memory-storage.js";
import {
	commitIndexDocuments,
	maintainIndexDocuments,
} from "../operations/index-documents.js";
import { scanProjectDocuments } from "../project-index-scan.js";
import { TasteMemoryLifecycleStore } from "../taste/TasteMemoryLifecycleStore.js";
import { CatCafeScanner } from "./CatCafeScanner.js";
import { detectScanner } from "./detect-scanner.js";
import {
	documentPathToAnchor,
	extractDocumentSourceEdges,
} from "./document-source-edges.js";
import type {
	EvidenceItem,
	EvidenceKind,
	ScannedEvidence,
} from "./interfaces.js";
import { GenericRepoScanner } from "./GenericRepoScanner.js";
import { isMarkdownSourcePath } from "./MarkdownPassageIndexer.js";
import { PublishedDocumentSource } from "./PublishedDocumentSource.js";
import { readIndexedProjectCue } from "../cue/sources/canonical-project-document.js";

const INDEXING_VERSION = 16;
const DOCUMENT_BATCH = 16;
const CHECKPOINT = "published_document_checkpoint_v1";
const REFRESH_FAILURE = "published_document_refresh_failure_v1";
const KIND_PRIORITY: Partial<Record<EvidenceKind, number>> = {
	feature: 4,
	decision: 3,
	architecture: 3,
	plan: 2,
	discussion: 2,
	research: 2,
	diary: 1,
	session: 1,
	lesson: 1,
	thread: 1,
	"pack-knowledge": 0, // F129: pack knowledge — lowest priority, never overwrites global docs
};

type Config = NonNullable<MemoryHostPorts["memoryData"]["projectIndex"]> & {
	librarySourceRoots?: readonly string[];
	localTasteRoot?: string;
};
type Storage = Pick<
	Awaited<ReturnType<typeof openMemoryStorage>>,
	"db" | "runWrite"
>;
type DocumentRow = {
	anchor: string;
	kind: EvidenceKind;
	sourcePath: string;
	sourceHash: string | null;
	tier: string | null;
};

export class ProjectDocumentIndex {
	readonly #shutdown = new AbortController();
	readonly #published: PublishedDocumentSource | undefined;
	readonly #scanner;
	readonly #root: string;
	readonly #librarySourceRoots: Set<string>;
	#last = Promise.resolve();
	#queuedPublishedRuns = 0;
	#publishedObservation?: Pick<PublishedIndexProjection, "observedVersion" | "publicationRef">;
	#timer?: ReturnType<typeof setInterval>;
	#started = false;

	constructor(
		private readonly storage: Storage,
		private readonly config: Config,
		private readonly queueVectors?: () => void,
	) {
		const { scanner, scanRoot } = detectScanner(
			config.docsRoot,
			config.excludes,
		);
		this.#scanner = scanner;
		this.#librarySourceRoots = new Set(config.librarySourceRoots);
		this.#root = config.publishedRoot
			? resolve(config.publishedRoot, "docs")
			: scanRoot;
		if (config.publishedRoot) {
			const db = storage.db;
			this.#published = new PublishedDocumentSource(config.publishedRoot, {
				exclude: config.excludes,
				ownerUserId: config.ownerUserId,
				lifecycle: new TasteMemoryLifecycleStore(db),
				localTasteRoot: config.localTasteRoot,
				lifecycleRevision: () =>
					createHash("sha256")
						.update(
							JSON.stringify(
								db
									.prepare(
										"SELECT source_path,status,projected_revision FROM taste_memory_lifecycle ORDER BY owner_user_id,source_path",
									)
									.all(),
							),
						)
						.digest("hex")
						.slice(0, 16),
			});
		}
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		const report = (error: unknown) => {
			if (!this.#shutdown.signal.aborted)
				console.warn("[memory] project index update failed", error);
		};
		void this.rebuild().catch(report);
		if (this.#published) {
			let refreshing = false;
			this.#timer = setInterval(() => {
				if (refreshing) return;
				refreshing = true;
				void this.run(undefined, false, true)
					.catch(report)
					.finally(() => {
						refreshing = false;
					});
			}, 30_000);
			this.#timer.unref();
		}
	}

	async close(): Promise<void> {
		this.#shutdown.abort();
		clearInterval(this.#timer);
		await this.#last;
	}

	rebuild(force = false, assertCurrent?: () => Promise<void>) {
		return this.run(undefined, force, false, assertCurrent);
	}

	update(paths: string[], assertCurrent: () => Promise<void>) {
		return this.run(paths, false, false, assertCurrent);
	}

	reindex(paths: string[], assertCurrent: () => Promise<void>) {
		const relativePaths = paths.map((path) => {
			const fromProject = path.replaceAll("\\", "/");
			return this.#scanner instanceof CatCafeScanner || this.#published
				? fromProject.replace(/^docs\//u, "")
				: fromProject;
		});
		return this.run(relativePaths, false, false, assertCurrent, true);
	}

	getPublishedStatus(): PublishedIndexProjection | undefined {
		if (!this.#published) return undefined;
		const meta = this.storage.db
			.prepare<[string], string>("SELECT value FROM embedding_meta WHERE key=?")
			.pluck();
		const saved = meta.get(CHECKPOINT);
		const checkpoint = saved ? JSON.parse(saved) as { root: string; revision: string; at: string } : undefined;
		const indexed = checkpoint?.root === this.#published.root ? checkpoint : undefined;
		const versions = {
			...(indexed ? { indexedVersion: indexed.revision, observedVersion: indexed.revision, lastSuccessAt: indexed.at } : {}),
			...this.#publishedObservation,
		};
		if (meta.get(REFRESH_FAILURE) === this.#published.root)
			return { ...versions, state: "degraded", error: "source_update_failed" };
		return !indexed || this.#queuedPublishedRuns
			? { ...versions, state: "pending" }
			: { ...versions, state: "up_to_date", pendingPaths: 0 };
	}

	readCue(input: { anchor: string; revision: string }) {
		return readIndexedProjectCue(this.storage.db, this.config.docsRoot, input, this.#published);
	}

	async readPublishedSource(anchor: string, expectedHash: string) {
		const source = this.#published;
		if (!source) return { status: "not_configured" as const };
		const select = this.storage.db.prepare<[string], { source_path: string | null; source_hash: string | null }>(
			"SELECT source_path, source_hash FROM evidence_docs WHERE anchor=? COLLATE NOCASE AND collection_id IS NULL AND world_id IS NULL",
		);
		const item = select.get(anchor);
		if (!item?.source_path) return { status: "unavailable" as const };
		if (item.source_hash !== expectedHash) return { status: "source_changed" as const };
		const snapshot = await source.snapshot();
		const scanned = (await snapshot.scan([item.source_path.replaceAll("\\", "/")]))
			.find(({ item: entry }) => entry.anchor === anchor);
		if (!scanned) return { status: "unavailable" as const };
		const actualHash = createHash("sha256").update(scanned.rawContent).digest("hex").slice(0, 16);
		const current = select.get(anchor);
		if (!current) return { status: "unavailable" as const };
		if (actualHash !== expectedHash || current.source_hash !== expectedHash || current.source_path !== item.source_path)
			return { status: "source_changed" as const };
		return { status: "ready" as const, content: scanned.rawContent, revision: snapshot.revision,
			sourcePath: item.source_path, authorizationPath: resolve(this.#root, item.source_path) };
	}

	async excludeLibrarySourceRoot(root: string, assertCurrent: () => Promise<void>) {
		await assertCurrent();
		this.#librarySourceRoots.add(root);
		await this.reconcileLibrarySources(assertCurrent);
	}

	reconcileLibrarySources(assertCurrent: () => Promise<void>) {
		return this.run(undefined, false, false, assertCurrent, false, true);
	}

	addExcludes(paths: string[]): void {
		if (this.#published) this.#published.addExcludePatterns(paths);
		else if (this.#scanner instanceof CatCafeScanner)
			this.#scanner.addExcludePatterns(paths);
	}

	private run(
		paths?: string[],
		force = false,
		refresh = false,
		assertCurrent?: () => Promise<void>,
		collectInvalidations = false,
		documentsOnly = false,
	) {
		const publishedRun = Boolean(this.#published && !paths);
		if (publishedRun) this.#queuedPublishedRuns++;
		const current = async () => {
			await assertCurrent?.();
			this.#shutdown.signal.throwIfAborted();
		};
		const result = this.#last.then(async () => {
			await current();
			const db = this.storage.db;
			if (collectInvalidations && paths) {
				const source = db.prepare<[string], string>(
					`SELECT anchor FROM evidence_docs
					 WHERE replace(source_path, char(92), '/') = ?
					   AND collection_id IS NULL AND world_id IS NULL`,
				).pluck();
				const anchors = new Set(paths.flatMap((path) => source.all(path)));
				const result = await this.project(current, paths, force, refresh);
				await current();
				const dependents = db.prepare<[string], string>(
					`SELECT edges.from_anchor FROM edges
					 JOIN evidence_docs ON evidence_docs.anchor = edges.from_anchor
					 WHERE edges.to_anchor = ? AND edges.relation IN ('related', 'evolved_from')
					   AND evidence_docs.collection_id IS NULL AND evidence_docs.world_id IS NULL`,
				).pluck();
				return { ...result, invalidated: [...new Set([...anchors].flatMap((anchor) => dependents.all(anchor)))] };
			}
			if (!this.#published || paths) return this.project(current, paths, force, refresh, documentsOnly);
			let indexed;
			try {
				indexed = await this.project(current, undefined, force, refresh, documentsOnly);
			} catch (error) {
				await this.storage.runWrite(async () => {
					await current();
					db.prepare("INSERT OR REPLACE INTO embedding_meta (key, value) VALUES (?, ?)")
						.run(REFRESH_FAILURE, this.#published!.root);
				});
				throw error;
			}
			if (db.prepare("SELECT 1 FROM embedding_meta WHERE key = ? AND value = ?").get(REFRESH_FAILURE, this.#published.root)) {
				await this.storage.runWrite(async () => {
					await current();
					db.prepare("DELETE FROM embedding_meta WHERE key = ? AND value = ?")
						.run(REFRESH_FAILURE, this.#published!.root);
				});
			}
			return indexed;
		});
		const finish = () => {
			if (publishedRun) this.#queuedPublishedRuns--;
		};
		this.#last = result.then(finish, finish);
		return result;
	}

	private async project(
		current: () => Promise<void>,
		paths: string[] | undefined,
		force: boolean,
		refresh: boolean,
		documentsOnly = false,
	) {
		const started = Date.now();
		const { db, runWrite } = this.storage;
		const write = <T>(work: () => T) =>
			runWrite(async () => {
				await current();
				return work();
			});
		const maintain = (input: MemoryIndexDocumentsMaintain["input"]) =>
			write(() => maintainIndexDocuments(db, input));
		const meta = db
			.prepare<[string], string>("SELECT value FROM embedding_meta WHERE key=?")
			.pluck();
		const priorClaims = meta.get("document_source_claims");
		const claims = new Map<string, string>(
			priorClaims ? JSON.parse(priorClaims) : [],
		);
		const snapshot = await this.#published?.snapshot(refresh);
		if (snapshot && !paths)
			this.#publishedObservation = { observedVersion: snapshot.revision, publicationRef: snapshot.publicationRef };
		const prior = meta.get(CHECKPOINT);
		let changed = paths?.map((path) => {
			const rel = relative(this.#root, resolve(this.#root, path));
			if (
				rel === ".." ||
				rel.startsWith("..\\") ||
				rel.startsWith("../") ||
				isAbsolute(rel)
			) {
				throw new Error("project index path is outside the admitted workspace");
			}
			return snapshot ? rel.replace(/\\/g, "/") : rel;
		});
		if (refresh && snapshot && prior) {
			const checkpoint = JSON.parse(prior) as {
				root: string;
				files: Array<[string, string]>;
			};
			if (checkpoint.root === this.#published!.root) {
				const previous = new Map(checkpoint.files);
				changed = [
					...new Set([...previous.keys(), ...snapshot.files.keys()]),
				].filter((path) => previous.get(path) !== snapshot.files.get(path));
				const recovered = db
					.prepare<[], string>(
						"SELECT DISTINCT source_path FROM evidence_docs WHERE source_hash IS NULL AND source_path IS NOT NULL",
					)
					.pluck()
					.all();
				changed.push(
					...recovered.filter(
						(path) => snapshot.files.has(path) && !changed!.includes(path),
					),
				);
				if (!changed.length)
					return {
						docsIndexed: 0,
						docsSkipped: 0,
						durationMs: Date.now() - started,
					};
			}
		}
		const full = changed === undefined || priorClaims === undefined;
		const scanProjection = async (selected?: string[]): Promise<ScannedEvidence[]> => {
			if (snapshot) return snapshot.scan(selected);
			await access(this.#root);
			if (!selected)
				return scanProjectDocuments(
					this.#root,
					this.#scanner instanceof GenericRepoScanner,
					this.#scanner instanceof CatCafeScanner
						? (this.#scanner.getExcludePatterns() ?? [])
						: [],
					this.#shutdown.signal,
				);
			const canonicalRoot = await realpath(this.#root);
			const files = await Promise.all(selected.map(async (path) => {
				const source = resolve(this.#root, path);
				const actual = await realpath(source).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
					throw error;
				});
				if (!actual || relative(resolve(canonicalRoot, path), actual) !== "") return null;
				return this.#scanner.parseSingle?.(actual, canonicalRoot);
			}));
			return files.filter((file): file is ScannedEvidence => file != null);
		};
		const scan = async (selected?: string[]) => {
			const candidates = await scanProjection(selected);
			if (!this.#librarySourceRoots.size) return candidates;
			const canonical = await realpath(this.#root).catch(() => this.#root);
			return candidates.filter(({ item }) => {
				if (!item.sourcePath) return true;
				const path = resolve(canonical, item.sourcePath);
				return [...this.#librarySourceRoots].every((root) => {
					const local = relative(root, path);
					return isAbsolute(local) || local.split(sep).includes("..");
				});
			});
		};
		const scanned = await scan(full ? undefined : changed);
		await current();
		const indexedRows = db
			.prepare<[], DocumentRow>(
				`SELECT anchor,kind,source_path AS sourcePath,source_hash AS sourceHash,provenance_tier AS tier
        FROM evidence_docs WHERE collection_id IS NULL AND world_id IS NULL AND pack_id IS NULL
        AND kind NOT IN ('thread','session','diary') AND source_path IS NOT NULL`,
			)
			.all();
		const owners = new Map(indexedRows.map((row) => [row.anchor, row]));
		const affected = new Set<string>();
		if (full) {
			claims.clear();
			for (const row of indexedRows) affected.add(row.anchor);
		} else {
			for (const path of changed!) {
				const previous = claims.get(path);
				if (previous) affected.add(previous);
				claims.delete(path);
			}
		}
		for (const source of scanned) {
			if (!source.item.sourcePath) continue;
			claims.set(source.item.sourcePath, source.item.anchor);
			affected.add(source.item.anchor);
		}
		// A removed winning file may leave a lower-priority claim for the same anchor.
		const sourcePaths = new Set(scanned.map(({ item }) => item.sourcePath));
		const inherited = full
			? []
			: [...claims].flatMap(([path, anchor]) =>
					affected.has(anchor) && !sourcePaths.has(path) ? [path] : [],
				);
		const candidates = [...scanned, ...(await scan(inherited))];
		const winners = new Map<string, (typeof candidates)[number]>();
		for (const candidate of candidates) {
			const { anchor, kind } = candidate.item;
			const previous = winners.get(anchor);
			if (
				!previous ||
				(KIND_PRIORITY[kind] ?? 0) >= (KIND_PRIORITY[previous.item.kind] ?? 0)
			) {
				winners.set(anchor, candidate);
			}
		}
		const removed = [...affected].filter(
			(anchor) => owners.has(anchor) && !winners.has(anchor),
		);
		if (removed.length) await maintain({ kind: "remove", anchors: removed });
		let docsSkipped = 0;
		const publish = [];
		const reindex =
			force || meta.get("indexing_version") !== String(INDEXING_VERSION);
		for (const { item, passages, rawContent, provenance } of winners.values()) {
			const sourceHash = createHash("sha256")
				.update(rawContent || item.title)
				.digest("hex")
				.slice(0, 16);
			const before = owners.get(item.anchor);
			if (
				!reindex &&
				before?.sourceHash === sourceHash &&
				before.sourcePath === (item.sourcePath ?? null) &&
				(before.tier || !provenance.tier)
			) {
				docsSkipped++;
				continue;
			}
			publish.push({
				item: {
					...item,
					sourceHash,
					provenance,
					authority: item.authority ?? pathToAuthority(item.sourcePath ?? ""),
				},
				passages: isMarkdownSourcePath(item.sourcePath) ? passages : undefined,
			});
			await yieldToIo(undefined, { signal: this.#shutdown.signal });
		}
		if (full && !documentsOnly && this.config.transcriptDataDir) {
			const excluded = new Set(await this.config.listExcludedThreadIds?.());
			const sessions = await this.discoverSessionDigests(
				this.config.transcriptDataDir,
				excluded,
			);
			const prior = db
				.prepare<[string], string>(
					"SELECT source_hash FROM evidence_docs WHERE anchor=?",
				)
				.pluck();
			for (const item of sessions) {
				if (!force && prior.get(item.anchor) === item.sourceHash) docsSkipped++;
				else
					publish.push({
						item: {
							...item,
							authority: pathToAuthority(item.sourcePath ?? ""),
						},
						passages: undefined,
					});
			}
			const live = new Set(sessions.map((row) => row.anchor));
			const stale = db
				.prepare<[], string>(
					"SELECT anchor FROM evidence_docs WHERE kind='session' AND source_path LIKE 'transcripts/threads/%'",
				)
				.pluck()
				.all()
				.filter((anchor) => !live.has(anchor));
			if (stale.length) await maintain({ kind: "remove", anchors: stale });
		}
		const committed: string[] = [];
		for (let offset = 0; offset < publish.length; offset += DOCUMENT_BATCH) {
			const batch = publish.slice(offset, offset + DOCUMENT_BATCH);
			committed.push(
				...(await write(() => commitIndexDocuments(db, batch))).committed,
			);
		}
		const affectedEdges = new Set(affected);
		const linked = db
			.prepare<[string], string>(
				"SELECT DISTINCT from_anchor FROM edges WHERE to_anchor=? AND relation='doc_link' AND provenance='content'",
			)
			.pluck();
		if (!full)
			for (const anchor of affected)
				for (const dependent of linked.all(anchor))
					affectedEdges.add(dependent);
		const pathsToAnchors = documentPathToAnchor(
			[...claims].map(([sourcePath, anchor]) => ({ sourcePath, anchor })),
			this.#root,
		);
		const edgeSources = full
			? [...winners.values()]
			: await scan(
					[...claims].flatMap(([path, anchor]) =>
						affectedEdges.has(anchor) ? [path] : [],
					),
				);
		const stored = db
			.prepare<[string], string>(
				"SELECT source_path FROM evidence_docs WHERE anchor=?",
			)
			.pluck();
		const edges = edgeSources.flatMap(({ item, rawContent }) =>
			rawContent && stored.get(item.anchor) === item.sourcePath
				? extractDocumentSourceEdges(
						item,
						rawContent,
						pathsToAnchors,
						this.#root,
					)
				: [],
		);
		if (affectedEdges.size || full)
			await maintain({
				kind: "edges",
				anchors: full ? undefined : [...affectedEdges],
				edges,
			});
		for (let offset = 0; offset < committed.length; offset += DOCUMENT_BATCH) {
			await maintain({
				kind: "mentions",
				anchors: committed.slice(offset, offset + DOCUMENT_BATCH),
			});
		}
		await maintain({
			kind: "finish",
			claims: [...claims],
			...(full ? { indexingVersion: INDEXING_VERSION } : {}),
		});
		if (snapshot && (full || refresh)) {
			await maintain({
				kind: "checkpoint",
				root: this.#published!.root,
				revision: snapshot.revision,
				files: [...snapshot.files],
				at: new Date().toISOString(),
			});
		}
		if ((committed.length || removed.length) && this.queueVectors)
			await write(this.queueVectors);
		return {
			docsIndexed: committed.length,
			docsSkipped: docsSkipped + publish.length - committed.length,
			durationMs: Date.now() - started,
		};
	}

	private async discoverSessionDigests(
		transcriptDataDir: string,
		excludedThreadIds: Set<string>,
	): Promise<EvidenceItem[]> {
		const results: EvidenceItem[] = [];
		const threadsDir = join(transcriptDataDir, "threads");

		let threadIds: string[];
		try {
			threadIds = readdirSync(threadsDir).filter((e) => {
				try {
					return statSync(join(threadsDir, e)).isDirectory();
				} catch {
					return false;
				}
			});
		} catch {
			return results;
		}

		for (const threadId of threadIds) {
			if (excludedThreadIds?.has(threadId)) continue;
			const threadPath = join(threadsDir, threadId);
			let catIds: string[];
			try {
				catIds = readdirSync(threadPath).filter((e) => {
					try {
						return statSync(join(threadPath, e)).isDirectory();
					} catch {
						return false;
					}
				});
			} catch {
				continue;
			}

			for (const catId of catIds) {
				const sessionsPath = join(threadPath, catId, "sessions");
				let sessionIds: string[];
				try {
					sessionIds = readdirSync(sessionsPath).filter((e) => {
						try {
							return statSync(join(sessionsPath, e)).isDirectory();
						} catch {
							return false;
						}
					});
				} catch {
					continue;
				}

				for (const sessionId of sessionIds) {
					const digestPath = join(
						sessionsPath,
						sessionId,
						"digest.extractive.json",
					);
					try {
						const raw = await readFile(digestPath, "utf-8");
						const digest = JSON.parse(raw) as {
							sessionId: string;
							threadId: string;
							catId: string;
							seq: number;
							time: { createdAt: number; sealedAt: number };
							invocations?: Array<{ toolNames?: string[] }>;
							filesTouched?: Array<{ path: string }>;
						};

						const toolNames = (digest.invocations ?? [])
							.flatMap((inv) => inv.toolNames ?? [])
							.filter((v, i, a) => a.indexOf(v) === i);
						const files = (digest.filesTouched ?? []).map((f) => f.path);
						const summary = [
							`Session ${digest.seq} by ${digest.catId}`,
							toolNames.length > 0 ? `Tools: ${toolNames.join(", ")}` : "",
							files.length > 0
								? `Files: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` (+${files.length - 5})` : ""}`
								: "",
						]
							.filter(Boolean)
							.join(". ");

						const sourceHash = createHash("sha256")
							.update(raw)
							.digest("hex")
							.slice(0, 16);
						const anchor = `session-${sessionId}`;

						results.push({
							anchor,
							kind: "session",
							status: "active",
							title: `Session ${digest.seq} — ${digest.catId} @ ${threadId.slice(0, 12)}`,
							summary,
							keywords: toolNames,
							sourcePath: `transcripts/threads/${threadId}/${catId}/sessions/${sessionId}`,
							sourceHash,
							updatedAt: new Date(digest.time.sealedAt).toISOString(),
						});
					} catch {
						// digest doesn't exist or parse error — skip
					}
				}
			}
		}

		return results;
	}
}
