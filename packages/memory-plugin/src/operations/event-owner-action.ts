import {
	eventOwnerActionDispatchSchema,
	eventViewSourceResultSchema,
	type MemoryEventPageSourcePort,
} from "@clowder-ai/plugin-memory-contract/proposals";
import type { PluginActionContext } from "@clowder-ai/plugin-sdk";
import {
	type EventMemoryOwnerActionEvidence,
	type EventMemoryStore,
	eventMemoryRevision,
} from "../events/EventMemoryStore.js";
import type { MemoryHostPorts } from "../host-port.js";
import type { openMemoryStorage } from "../open-memory-storage.js";

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, "events" | "runWrite">;
type Source = Pick<MemoryHostPorts["memorySource"], "caller" | "assertCurrent">;
type SourceReaders = Pick<MemoryEventPageSourcePort, "readSource">;

function ownerReceipt(
	memoryId: string,
	evidence: EventMemoryOwnerActionEvidence,
	outcome: "applied" | "replayed",
) {
	if (evidence.action !== "hard_forget") {
		if (!evidence.revision || !evidence.status) throw new Error("Event owner receipt is incomplete");
		return {
			action: evidence.action,
			outcome,
			memoryId,
			revision: evidence.revision,
			status: evidence.status,
		};
	}
	return {
		action: "hard_forget" as const,
		outcome,
		memoryId,
		forgetScope: {
			canonicalMemory: "deleted" as const,
			derivedProjections: "invalidated" as const,
			originalSource: "preserved" as const,
			immutableAudit: "not_applicable" as const,
		},
	};
}

export function createEventOwnerActionDispatcher(
	storage: Storage,
	source: Source,
	native: SourceReaders,
	configuredOwner: string,
) {
	return (value: unknown, actor?: PluginActionContext) => {
		if (actor?.catId !== "user" || actor.userId !== configuredOwner || actor.browserAuthority !== "confirmed")
			throw new Error("Event owner action access denied");
		actor.signal?.throwIfAborted();
		return dispatchEventOwnerAction(storage.events, source, native, value, storage.runWrite, configuredOwner);
	};
}

export async function dispatchEventOwnerAction(
	store: EventMemoryStore,
	source: Source,
	native: SourceReaders,
	value: unknown,
	runWrite: Storage["runWrite"] = async (work) => work(),
	configuredOwner?: string,
) {
	const request = eventOwnerActionDispatchSchema.parse(value);
	const {
		userId: ownerUserId,
		viewer,
		privateOwnerAccess,
	} = await source.caller();
	if (viewer.type !== "user" || !privateOwnerAccess || (configuredOwner && ownerUserId !== configuredOwner))
		throw new Error("Event owner action access denied");
	await source.assertCurrent();
	const { eventId, command } = request.input;
	const { action, expectedRevision } = command;
	const prior = () => store.lookupOwnerAction(eventId, ownerUserId, command);
	const previous = prior();
	if (request.operation === "event.owner_action_recover") {
		return previous.outcome === "recorded" ? ownerReceipt(eventId, previous.evidence, "applied") : null;
	}
	if (previous.outcome === "recorded") return ownerReceipt(eventId, previous.evidence, "replayed");
	if (previous.outcome === "idempotency_conflict") return { error: previous.outcome } as const;

	const event = store.getEvent(eventId);
	if (!event || event.ownerUserId !== ownerUserId)
		return { error: "not_available" } as const;
	if (eventMemoryRevision(event) !== expectedRevision)
		return { error: "stale_revision" } as const;
	let sourceAvailable = true;
	if (action === "correct") {
		const { threadId, messageId } = event;
		const read = native.readSource && eventViewSourceResultSchema.parse(await native.readSource({ eventId, threadId, messageId }));
		sourceAvailable = read?.status === "ready" && read.sources[0].threadId === threadId && read.sources[0].messageId === messageId;
	}
	const { updatedAt } = request.input;
	return runWrite(async () => {
		await source.assertCurrent();
		if (!sourceAvailable) {
			const committed = prior();
			if (committed.outcome === "recorded") return ownerReceipt(eventId, committed.evidence, "replayed");
			return { error: committed.outcome === "idempotency_conflict" ? committed.outcome : "source_unavailable" } as const;
		}
		const result = store.commitOwnerAction(eventId, ownerUserId, command, updatedAt);
		switch (result.outcome) {
			case "applied":
				return ownerReceipt(eventId, {
					action,
					revision: eventMemoryRevision(result.event),
					status: result.event.status,
				}, "applied");
			case "forgotten":
				return ownerReceipt(eventId, { action: "hard_forget" }, "applied");
			case "replayed":
				return ownerReceipt(eventId, result.evidence, "replayed");
			default:
				return { error: result.outcome };
		}
	});
}
