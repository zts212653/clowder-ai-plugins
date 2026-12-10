import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { EventMemoryStore } from "../dist/events/EventMemoryStore.js";
import { memorySqliteBinding } from "../dist/open-memory-storage.js";
import { recordEventAdmission } from "../src/operations/event-live-admission.js";

test("live admitted input preserves literal matches, winning target, owner scope and retry identity", async (t) => {
	const store = new EventMemoryStore(
		":memory:",
		(path) => new Database(path, { nativeBinding: memorySqliteBinding() }),
	);
	await store.initialize();
	t.after(() => store.close());
	const input = {
		ownerUserId: "exact-owner",
		threadId: "admitted-thread",
		messageId: "original",
		catId: "winning-model",
		timestamp: 123,
		content:
			"「脚手架」= 定义。脚手架 @different-model；钛合金内裤。" +
			"内".repeat(200),
	};
	const scope = {
		userId: input.ownerUserId,
		threadId: input.threadId,
		invocationId: input.messageId,
		catId: input.catId,
		assertCurrent: async () => {},
	};
	await assert.rejects(
		recordEventAdmission(store, input, { ...scope, userId: "foreign" }),
		/authority/,
	);
	await assert.rejects(
		recordEventAdmission(store, input, {
			...scope,
			signal: AbortSignal.abort(new Error("stopped")),
		}),
		/stopped/,
	);
	assert.equal(store.listEvents({ ownerUserId: input.ownerUserId }).length, 0);
	assert.deepEqual(await recordEventAdmission(store, input, scope), {
		marked: 2,
	});
	assert.deepEqual(await recordEventAdmission(store, input, scope), {
		marked: 0,
	});
	const records = store.listEvents({ ownerUserId: input.ownerUserId });
	assert.deepEqual(
		new Set(records.map(({ type }) => type)),
		new Set(["脚手架", "钛合金内裤"]),
	);
	assert.equal(store.listEvents({ ownerUserId: "foreign" }).length, 0);
	assert.ok(
		records.every(
			({ cat, messageId, threadId, timestamp, confidence, summary }) =>
				cat === input.catId &&
				messageId === input.messageId &&
				threadId === input.threadId &&
				timestamp === input.timestamp &&
				confidence === "high" &&
				summary === `${input.content.slice(0, 200)}…`,
		),
	);
});
