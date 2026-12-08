import assert from "node:assert/strict";
import test from "node:test";
import {
	eventOwnerActionResultSchemas,
	type MemoryEventPageSourcePort,
} from "@clowder-ai/plugin-memory-contract/proposals";
import Database from "better-sqlite3";
import {
	EventMemoryStore,
	eventMemoryRevision,
} from "../src/events/EventMemoryStore.js";
import { dispatchEventOwnerAction } from "../src/operations/event-owner-action.js";

test("event owner mutation rechecks original source, preserves revision and recovers retired and forgotten events", async (t) => {
	const db = new EventMemoryStore(":memory:", (path) => new Database(path));
	await db.initialize();
	t.after(() => db.close());
	const owner = "owner";
	const foreign = "foreign";
	const event = db.markEvent(
		{
			type: "scope_correction",
			trigger: "human_brake",
			cat: "agent",
			threadId: "original-thread",
			messageId: "original-message",
			timestamp: 10,
			summary: "Original",
			cognitiveTransition: "scope_correction",
			relatedHarness: ["F321"],
			confidence: "high",
		},
		owner,
	).event!;
	const eventId = event.eventId;
	let currentOwner = owner;
	let privateOwnerAccess = true;
	let sourceReadable = false;
	let sourceReads = 0;
	const scope = {
		async caller() {
			return {
				userId: currentOwner,
				viewer: { type: "user" as const },
				privateOwnerAccess,
				threadId: "default",
				invocationId: "test",
			};
		},
		async assertCurrent() {},
	};
	const native: Pick<MemoryEventPageSourcePort, "readSource"> = {
		async readSource(coordinate: {
			eventId: string;
			threadId: string;
			messageId: string;
		}) {
			assert.deepEqual(coordinate, {
				eventId,
				threadId: event.threadId,
				messageId: event.messageId,
			});
			sourceReads += 1;
			return sourceReadable
				? {
						status: "ready" as const,
						sources: [
							{
								label: "Original",
								occurredAt: 10,
								speaker: "owner",
								canOpen: true as const,
								threadId: event.threadId,
								messageId: event.messageId,
							},
						],
					}
				: { status: "unavailable" as const, sources: [] };
		},
	};
	type Command = {
		action: "correct" | "retire" | "hard_forget";
		expectedRevision: string;
		requestId: string;
		patch?: { summary: string };
		confirmed?: boolean;
	};
	async function apply(command: Command) {
		return eventOwnerActionResultSchemas["event.owner_action"].parse(
			await dispatchEventOwnerAction(db, scope, native, {
				operation: "event.owner_action",
				input: { eventId, command, updatedAt: 20 },
			}),
		);
	}
	async function recover(command: Command) {
		return eventOwnerActionResultSchemas["event.owner_action_recover"].parse(
			await dispatchEventOwnerAction(db, scope, native, {
				operation: "event.owner_action_recover",
				input: { eventId, command },
			}),
		);
	}
	const originalRevision = eventMemoryRevision(event);
	const correction = {
		action: "correct" as const,
		expectedRevision: originalRevision,
		requestId: "test-request:" + "c".repeat(32),
		patch: { summary: "Corrected" },
	};
	privateOwnerAccess = false;
	await assert.rejects(apply(correction), /access denied/);
	privateOwnerAccess = true;
	currentOwner = foreign;
	assert.deepEqual(await apply(correction), { error: "not_available" });
	assert.equal(await recover(correction), null);
	currentOwner = owner;
	assert.deepEqual(await apply(correction), { error: "source_unavailable" });
	assert.equal(await recover(correction), null);
	sourceReadable = true;
	const corrected = await apply(correction);
	assert.ok("revision" in corrected);
	assert.equal(db.getEvent(eventId)?.summary, "Corrected");
	assert.equal(sourceReads, 2);
	assert.deepEqual(await recover(correction), corrected);
	assert.deepEqual(await apply(correction), { error: "stale_revision" });

	const retirement = {
		action: "retire" as const,
		expectedRevision: corrected.revision,
		requestId: "test-request:" + "r".repeat(32),
	};
	const retired = await apply(retirement);
	assert.ok("revision" in retired);
	assert.equal(retired.status, "retired");
	assert.deepEqual(await recover(retirement), retired);
	const forget = {
		action: "hard_forget" as const,
		expectedRevision: retired.revision,
		requestId: "test-request:" + "f".repeat(32),
	};
	await assert.rejects(apply(forget));
	const forgotten = await apply({ ...forget, confirmed: true });
	assert.deepEqual(forgotten, {
		action: "hard_forget",
		outcome: "applied",
		memoryId: eventId,
		forgetScope: {
			canonicalMemory: "deleted",
			derivedProjections: "invalidated",
			originalSource: "preserved",
			immutableAudit: "not_applicable",
		},
	});
	assert.deepEqual(await recover({ ...forget, confirmed: true }), forgotten);
	assert.equal(
		await recover({ ...retirement, requestId: forget.requestId }),
		null,
	);
	assert.equal(db.getEvent(eventId), null);
	assert.equal(sourceReads, 2);
});
