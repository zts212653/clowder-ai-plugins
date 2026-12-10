import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	cueRecallThreadEventsResponseSchema,
	type MemoryRecallPageSourcePort,
} from "@clowder-ai/plugin-memory-contract/cue";
import type {
	PluginMessage,
	PluginThreadSummary,
} from "@clowder-ai/plugin-sdk";
import Database from "better-sqlite3";
import { createMemoryPluginModule } from "../dist/plugin-entrypoint.js";
import { MemoryCueEpisodeStore } from "../src/cue/MemoryCueEpisodeStore.js";
import type { MemoryHostPorts } from "../src/host-port.js";
import { fakeKv, host, manifest } from "./host-fixture.js";

const owner = "owner";
const ownedThread = "owned-thread";
const sharedThread = "shared-thread";
const catId = "reviewer";
const proposalId = "taste-approval";
const tastePath = "private/taste/fixture.md";
const nativeSource = "plugin-owned-source";
const legacySource = "legacy-source";
const content = [
	"---",
	"when: 2026-12-09",
	'quotes: ["Canonical private Taste title"]',
	'scene: "Private scene should not leave the Recall projection."',
	'tags: ["history"]',
	"privacy: sensitive",
	"catId: reviewer",
	`proposalId: ${proposalId}`,
	"---",
	"",
].join("\n");

async function fixture(t: test.TestContext, useLegacy: boolean) {
	const root = mkdtempSync(join(tmpdir(), "recall-module-taste-"));
	let stop: (() => void | Promise<void>) | undefined;
	t.after(async () => {
		await stop?.();
		rmSync(root, { recursive: true, force: true });
	});
	const memoryFile = join(root, "evidence.sqlite");
	const vignette = join(root, tastePath);
	mkdirSync(dirname(vignette), { recursive: true });
	writeFileSync(vignette, content);
	writeFileSync(
		join(root, "legacy-taste-proposals.json"),
		JSON.stringify({
			v: 1,
			owners: [
				{
					ownerUserId: owner,
					proposals: {
						[`taste-proposal:${proposalId}`]: {
							id: proposalId,
							userId: owner,
							threadId: ownedThread,
							catId,
							sourceMessageId: nativeSource,
							scene: "Fixture proposal",
							quote: "Fixture quote",
							dimension: "visual-quality",
							privacy: "sensitive",
							tags: '["history"]',
							createdAt: "100",
							approvedAt: "200",
							approvedBy: owner,
							status: "approved",
							vignettePath: tastePath,
						},
					},
				},
			],
		}),
	);
	const now = Date.now();
	const db = new Database(memoryFile);
	db.exec(
		readFileSync(
			new URL("./fixtures/compatible-evidence-v84.sql", import.meta.url),
			"utf8",
		),
	);
	db.exec("INSERT INTO schema_version VALUES (84, '2026-12-09')");
	const revision = `sha256:${createHash("sha256").update(content).digest("hex")}`;
	const ledger = new MemoryCueEpisodeStore(db);
	for (const [threadId, id, family] of [
		[ownedThread, "trusted-taste", "taste"],
		[ownedThread, "unknown-taste", "taste"],
		[ownedThread, "foreign-taste", "taste"],
		[sharedThread, "shared-taste", "taste"],
		[sharedThread, "shared-foreign-taste", "taste"],
		[sharedThread, "shared-overview", "thread_overview"],
	] as const) {
		ledger.append({
			eventId: id,
			idempotencyKey: id,
			cueId: id,
			opportunityId: id,
			scope: { ownerUserId: owner, threadId, invocationId: id },
			consumerCatId: catId,
			resolverFamily: family,
			sourceAnchor:
				family === "taste"
					? `taste-vignette:${tastePath}`
					: "thread-overview:prior",
			sourceRevision: revision,
			axis: "consumption",
			consumptionOutcome: "presented",
			catalogVersion: 9,
			resolverVersion: 1,
			occurredAt: now,
		});
	}
	db.close();

	const thread = (id: string, createdBy: string): PluginThreadSummary => ({
		id,
		createdBy,
		title: id,
		createdAt: 0,
		lastActiveAt: now,
		preferredCats: [],
		featureRefs: [],
		deepLinkUrl: `/thread/${id}`,
	});
	const threads = [
		thread(ownedThread, owner),
		thread(sharedThread, "collaborator"),
	];
	const message: PluginMessage = {
		id: nativeSource,
		threadId: ownedThread,
		userId: owner,
		catId: null,
		from: { kind: "user", userId: owner },
		content: "Private original message.",
		mentions: [],
		timestamp: now - 2,
		sourceRevision: "native-revision",
	};
	const legacyProposalReads: string[] = [];
	const legacyPort: MemoryRecallPageSourcePort = {
		async admitRecallThreadEvents({ threadId }) {
			return threads.some(({ id }) => id === threadId)
				? { includeMatter: false }
				: null;
		},
		async listRecallThreads() {
			return threads.map(({ id, title }) => ({ id, title: title ?? id }));
		},
		async readRecallThread({ threadId }) {
			return threads.some(({ id }) => id === threadId)
				? { title: threadId }
				: null;
		},
		async readRecallReplies() {
			return [];
		},
		async readRecallCueMetadata({ resolverFamily, cueId }) {
			assert.equal(resolverFamily, "thread_overview");
			assert.equal(cueId, "shared-overview");
			return {
				kind: "thread_overview",
				title: "Legacy overview",
				href: "/thread/prior",
			};
		},
		async readRecallTasteProposal({ proposalId: requested }) {
			legacyProposalReads.push(requested);
			return {
				status: "approved",
				threadId: sharedThread,
				messageId: legacySource,
				vignettePath: tastePath,
			};
		},
		async readRecallMessage(ref) {
			return ref.threadId === sharedThread && ref.messageId === legacySource;
		},
	};
	const base = host(fakeKv().port, memoryFile, root) as ReturnType<
		typeof host
	> &
		Pick<MemoryHostPorts, "memorySource">;
	const generic = {
		...base,
		dataPath: root,
		memoryData: {
			dataDir: root,
			eventDbPath: ":memory:",
			tasteProjectRoot: root,
			tastePrivateRoot: root,
			tasteOwnerUserId: owner,
			projectIndex: { ownerUserId: owner, docsRoot: root },
		},
		...(useLegacy && { memoryRecallPage: legacyPort }),
		memorySource: {
			...base.memorySource,
			async caller() {
				return {
					userId: owner,
					viewer: { type: "user" as const },
					threadId: ownedThread,
					invocationId: "http",
					privateOwnerAccess: true,
				};
			},
			async admitCueInvocation() {
				return { status: 200 as const, consumerCatIds: [catId] };
			},
		},
		threads: {
			...base.threads,
			async list(input?: { threadIds?: readonly string[] }) {
				return threads.filter(({ id }) => input?.threadIds?.includes(id));
			},
			async get(id: string) {
				return threads.find((record) => record.id === id) ?? null;
			},
			async invocationBinding(id: string) {
				if (id === "foreign-taste" || id === "shared-foreign-taste")
					return { kind: "foreign" as const };
				if (id === "unknown-taste") return { kind: "unverified" as const };
				return {
					kind: "owned" as const,
					threadId: id === "shared-taste" ? sharedThread : ownedThread,
				};
			},
			async readMessages() {
				return [];
			},
		},
		messaging: {
			...base.messaging,
			async get(id: string) {
				return id === message.id ? message : null;
			},
			async readPublished() {
				return null;
			},
		},
	};
	const active = await createMemoryPluginModule()
		.create(manifest)
		.start(generic);
	stop = () => active.stop({ reason: "fixture-complete" });
	const invoke = active.actions["memory.dispatch"];
	assert.ok(invoke);
	const describe = active.actions["memory.describe"];
	assert.ok(describe);
	const descriptor = (await describe({})) as { operations: string[] };
	assert.ok(descriptor.operations.includes("cue.recall_thread_events"));
	return {
		async events(threadId: string) {
			return cueRecallThreadEventsResponseSchema.parse(
				await invoke({
					operation: "cue.recall_thread_events",
					input: { threadId, limit: 100 },
				}),
			);
		},
		legacyProposalReads,
	};
}

test("module Recall reads trusted Taste and original URL through the private plugin ledger without Host page ports", async (t) => {
	const f = await fixture(t, false);
	const owned = await f.events(ownedThread);
	assert.ok("sourceViews" in owned);
	const taste = owned.sourceViews.find(
		({ cueId }) => cueId === "trusted-taste",
	);
	assert.equal(taste?.title, "Canonical private Taste title");
	assert.equal(
		taste?.messageHref,
		`/thread/${ownedThread}?message=${nativeSource}`,
	);
	assert.ok(taste?.memoryHref?.includes("family=taste"));
	assert.equal(
		owned.sourceViews.find(({ cueId }) => cueId === "unknown-taste")?.title,
		undefined,
	);
	assert.equal(
		owned.sourceViews.find(({ cueId }) => cueId === "foreign-taste")
			?.sourceUnavailableReason,
		"scope_revoked",
	);
	assert.doesNotMatch(
		JSON.stringify(owned),
		/Private scene|Private original message/,
	);
	assert.deepEqual(await f.events(sharedThread), {
		status: 403,
		error: "Forbidden",
	});
	assert.deepEqual(f.legacyProposalReads, []);
});

test("module keeps shared and unverified historical rows on the admitted Host fallback alongside owned Taste", async (t) => {
	const f = await fixture(t, true);
	const owned = await f.events(ownedThread);
	assert.ok("sourceViews" in owned);
	assert.equal(
		owned.sourceViews.find(({ cueId }) => cueId === "trusted-taste")
			?.messageHref,
		`/thread/${ownedThread}?message=${nativeSource}`,
	);
	assert.equal(
		owned.sourceViews.find(({ cueId }) => cueId === "unknown-taste")
			?.messageHref,
		`/thread/${sharedThread}?message=${legacySource}`,
	);
	assert.equal(
		owned.sourceViews.find(({ cueId }) => cueId === "foreign-taste")?.href,
		null,
	);
	assert.deepEqual(f.legacyProposalReads, [proposalId]);

	const shared = await f.events(sharedThread);
	assert.ok("sourceViews" in shared);
	assert.equal(
		shared.sourceViews.find(({ cueId }) => cueId === "shared-taste")
			?.messageHref,
		`/thread/${sharedThread}?message=${legacySource}`,
	);
	assert.equal(
		shared.sourceViews.find(({ cueId }) => cueId === "shared-overview")?.title,
		"Legacy overview",
	);
	assert.equal(
		shared.sourceViews.find(({ cueId }) => cueId === "shared-foreign-taste")
			?.sourceUnavailableReason,
		"scope_revoked",
	);
	assert.deepEqual(f.legacyProposalReads, [proposalId, proposalId]);
});
