import type { InvocationObservedPayload } from "@clowder-ai/plugin-contract";
import type { PluginActionContext } from "@clowder-ai/plugin-sdk";
import type { openMemoryStorage } from "../open-memory-storage.js";
import type { DeliveredContinuityRecall } from "./continuity-recall.js";
import {
	RecallEventCorrelator,
	type RecallObservation,
} from "./recall-observation-correlator.js";
import { writeRecallBatch } from "./recall-write.js";
import type { ShadowRank } from "./recall-shadow-store.js";

const lookups = new Set([
	"search_evidence",
	"graph_resolve",
	"list_recent",
	"session_bootstrap",
	"cold_context",
]);
const correlator = new RecallEventCorrelator();

function trajectoryActivity(events: readonly RecallObservation[]) {
	const filesRead = new Set<string>();
	const filesModified = new Set<string>();
	for (const event of events) {
		if (event.toolName === "command_execution") {
			for (const path of event.readPaths ?? []) filesRead.add(path);
			continue;
		}
		const path = event.input?.filePath ?? event.input?.path;
		if (!path) continue;
		if (event.toolName === "Read") filesRead.add(path);
		if (event.toolName === "Write" || event.toolName === "Edit")
			filesModified.add(path);
	}
	const timestamps = events
		.map(({ timestamp }) => timestamp)
		.filter((timestamp) => timestamp > 0);
	return {
		filesRead: [...filesRead],
		filesModified: [...filesModified],
		duration:
			timestamps.length >= 2
				? Math.max(...timestamps) - Math.min(...timestamps)
				: 0,
	};
}

export async function recordInvocationRecall(
	storage: Pick<
		Awaited<ReturnType<typeof openMemoryStorage>>,
		"db" | "runWrite"
	>,
	payload: InvocationObservedPayload,
	caller?: PluginActionContext,
	continuity: readonly DeliveredContinuityRecall[] = [],
	readShadow?: (anchors: readonly string[]) => ShadowRank | undefined,
) {
	const { ownerUserId, invocationId, threadId, catId } = payload;
	if (
		!caller ||
		caller.userId !== ownerUserId ||
		caller.invocationId !== invocationId ||
		caller.threadId !== threadId ||
		caller.catId !== catId
	) {
		throw new Error(
			"Invocation observation authority does not match the completed member turn",
		);
	}
	const scope = { invocationId, threadId, catId };
	const all: RecallObservation[] = [
		...payload.events.map((event) => ({ ...event, ...scope })),
		...continuity.map(({ timestamp, query, references, surface }): RecallObservation => ({
			...scope, toolName: surface, timestamp, turnIndex: 0, status: 'success',
			presentation: { surface, kind: 'pointer' },
			input: { query, scope: 'docs' },
			result: { count: references.length, status: 'counted', references },
		})),
	];
	all.sort((left, right) => left.timestamp - right.timestamp);
	const hasPrivateHits = all.some((event) => lookups.has(event.toolName) && event.result?.redacted);
	const events = hasPrivateHits ? all.filter((event) => event.presentation || !lookups.has(event.toolName)) : all;
	const recalls = correlator.correlateWindow(events);
	if (!recalls.length) return;
	for (const recall of recalls) {
		if (recall.source !== 'pull') continue;
		const shadow = readShadow?.(recall.candidates.map(({ anchor }) => anchor));
		if (shadow) recall.shadowRankingJson = JSON.stringify(shadow);
	}
	const consumed = new Set(
		recalls.flatMap((event) => event.consumed.map(({ anchor }) => anchor)),
	);
	const traversals = events.flatMap(
		(event) =>
			event.result?.relations?.filter(({ to }) => consumed.has(to)) ?? [],
	);
	await storage.runWrite(async () => {
		await caller.assertCurrent();
		caller.signal?.throwIfAborted();
		writeRecallBatch(storage.db, {
			events: recalls,
			...(!hasPrivateHits ? { trajectory: trajectoryActivity(events) } : {}),
			traversals,
		});
	});
}
