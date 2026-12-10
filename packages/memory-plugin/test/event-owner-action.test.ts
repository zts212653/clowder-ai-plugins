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
import {
	createEventOwnerActionDispatcher,
	dispatchEventOwnerAction,
} from "../src/operations/event-owner-action.js";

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
	assert.deepEqual(await apply(correction), { ...corrected, outcome: "replayed" });
	const different = { ...correction, patch: { summary: "Different correction" } };
	assert.deepEqual(await apply(different), { error: "idempotency_conflict" });
	assert.equal(await recover(different), null);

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
	assert.deepEqual(await apply({ ...forget, confirmed: true }), { ...forgotten, outcome: "replayed" });
	assert.equal(
		await recover({ ...retirement, requestId: forget.requestId }),
		null,
	);
	assert.equal(db.getEvent(eventId), null);
	assert.equal(sourceReads, 2);
});

test("confirmed browser event writes use the serial writer and roll back if the durable receipt fails", async (t) => {
	const connection = new Database(":memory:");
	const events = new EventMemoryStore(":memory:", () => connection);
	await events.initialize();
	t.after(() => events.close());
	const event = events.markEvent({
		type: "scope_correction", trigger: "human_brake", cat: "agent", threadId: "thread", messageId: "message",
		timestamp: 10, summary: "Original", cognitiveTransition: null, relatedHarness: null, confidence: "high",
	}, "owner").event!;
	const request = {
		operation: "event.owner_action",
		input: {
			eventId: event.eventId, updatedAt: 20,
			command: { action: "retire", expectedRevision: eventMemoryRevision(event), requestId: "retirement:" + "x".repeat(32) },
		},
	};
	let tail = Promise.resolve();
	let serialEntries = 0;
	const dispatch = createEventOwnerActionDispatcher({
		events,
		runWrite<T>(work: () => T | Promise<T>) {
			const next = tail.then(() => { serialEntries += 1; return work(); });
			tail = next.then(() => undefined, () => undefined);
			return next;
		},
	}, {
		async caller() {
			return {
				userId: "owner", viewer: { type: "user" }, threadId: "thread",
				invocationId: "owner-http", privateOwnerAccess: true,
			};
		},
		async assertCurrent() {},
	}, {}, "owner");
	const actor = {
		userId: "owner", catId: "user", threadId: "thread", invocationId: "owner-http",
		browserAuthority: "confirmed", async assertCurrent() {},
	} as const;
	assert.throws(() => dispatch(request, { ...actor, browserAuthority: "session" }), /access denied/);
	connection.exec(`
		CREATE TRIGGER fail_action_receipt BEFORE INSERT ON event_memory_owner_action_evidence
		BEGIN SELECT RAISE(ABORT, 'receipt write interrupted'); END
	`);
	await assert.rejects(dispatch(request, actor), /receipt write interrupted/);
	assert.equal(events.getEvent(event.eventId)?.status, "active");
	assert.equal(events.getOwnerActionEvidence(event.eventId, "owner", request.input.command.requestId), null);
	connection.exec("DROP TRIGGER fail_action_receipt");
	const outcomes = await Promise.all([dispatch(request, actor), dispatch(request, actor)]);
	assert.deepEqual(outcomes.map((result) => result && "outcome" in result ? result.outcome : null).sort(), ["applied", "replayed"]);
	assert.equal(events.getEvent(event.eventId)?.status, "retired");
	assert.equal(connection.prepare("SELECT COUNT(*) FROM event_memory_owner_action_evidence").pluck().get(), 1);
	assert.equal(serialEntries, 3);
});

test("legacy event action evidence survives reopening and reserves its unverifiable request ID", async (t) => {
	const connection = new Database(":memory:");
	connection.exec(`
		CREATE TABLE event_memory_owner_action_evidence (
			ownerUserId TEXT NOT NULL, eventId TEXT NOT NULL, requestId TEXT NOT NULL, action TEXT NOT NULL,
			resultRevision TEXT, resultStatus TEXT, appliedAt INTEGER NOT NULL,
			PRIMARY KEY(ownerUserId, eventId, requestId)
		);
		INSERT INTO event_memory_owner_action_evidence VALUES ('owner', 'old-event', 'historical-request', 'hard_forget', NULL, NULL, 100);
	`);
	const events = new EventMemoryStore(":memory:", () => connection);
	await events.initialize();
	t.after(() => events.close());
	assert.deepEqual(events.getOwnerActionEvidence("old-event", "owner", "historical-request"), { action: "hard_forget" });
	const command = {
		action: "hard_forget", requestId: "historical-request",
		expectedRevision: "sha256:" + "a".repeat(64), confirmed: true,
	} as const;
	assert.deepEqual(events.commitOwnerAction("old-event", "owner", command, 101), { outcome: "idempotency_conflict" });
	assert.deepEqual(events.lookupOwnerAction("old-event", "foreign", command), { outcome: "missing" });
});
