import {
	eventOwnerActionDispatchSchema,
	eventOwnerActionResultSchemas,
	type MemoryEventPageSourcePort,
} from "@clowder-ai/plugin-memory-contract/proposals";
import {
	type EventMemoryStore,
	eventMemoryRevision,
} from "../events/EventMemoryStore.js";
import type { MemoryHostPorts } from "../host-port.js";

const applied = "applied" as const;
function forgotten(memoryId: string) {
	return {
		action: "hard_forget" as const,
		outcome: applied,
		memoryId,
		forgetScope: {
			canonicalMemory: "deleted" as const,
			derivedProjections: "invalidated" as const,
			originalSource: "preserved" as const,
			immutableAudit: "not_applicable" as const,
		},
	};
}

export async function dispatchEventOwnerAction(
	store: EventMemoryStore,
	source: Pick<MemoryHostPorts["memorySource"], "caller" | "assertCurrent">,
	native: Pick<MemoryEventPageSourcePort, "readSource">,
	value: unknown,
) {
	const request = eventOwnerActionDispatchSchema.parse(value);
	const {
		userId: ownerUserId,
		viewer,
		privateOwnerAccess,
	} = await source.caller();
	if (viewer.type !== "user" || !privateOwnerAccess)
		throw new Error("Event owner action access denied");
	await source.assertCurrent();
	const { eventId, command } = request.input;
	const { action, requestId, expectedRevision } = command;
	if (request.operation === "event.owner_action_recover") {
		const evidence = store.getOwnerActionEvidence(
			eventId,
			ownerUserId,
			requestId,
		);
		if (!evidence || evidence.action !== action) return null;
		if (evidence.action === "hard_forget") return forgotten(eventId);
		if (!evidence.revision || !evidence.status) return null;
		return eventOwnerActionResultSchemas[request.operation].parse({
			action,
			outcome: applied,
			memoryId: eventId,
			revision: evidence.revision,
			status: evidence.status,
		});
	}

	const event = store.getEvent(eventId);
	if (!event || event.ownerUserId !== ownerUserId)
		return { error: "not_available" };
	if (eventMemoryRevision(event) !== expectedRevision)
		return { error: "stale_revision" };
	if (action === "correct") {
		const read = await native.readSource?.({
			eventId,
			threadId: event.threadId,
			messageId: event.messageId,
		});
		if (read?.status !== "ready") return { error: "source_unavailable" };
		await source.assertCurrent();
	}
	const target = { eventId, ownerUserId, expectedRevision, requestId };
	const updatedAt = request.input.updatedAt;
	const mutation =
		command.action === "correct"
			? store.correctEvent({ ...target, patch: command.patch, updatedAt })
			: command.action === "retire"
				? store.retireEvent({ ...target, updatedAt })
				: store.hardForgetEvent(target);
	if (
		mutation.outcome === "not_available" ||
		mutation.outcome === "stale_revision"
	)
		return { error: mutation.outcome };
	if (action === "hard_forget") {
		if (mutation.outcome !== "forgotten")
			throw new Error("Event hard-forget returned an invalid store outcome");
		return forgotten(eventId);
	}
	if (mutation.outcome !== "applied")
		throw new Error("Event update returned an invalid store outcome");
	return eventOwnerActionResultSchemas[request.operation].parse({
		action,
		outcome: applied,
		memoryId: eventId,
		revision: eventMemoryRevision(mutation.event),
		status: mutation.event.status,
	});
}
