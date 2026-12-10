import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { importPendingRecallActions } from "../src/operations/legacy-recall-actions.js";
import { provisionEvidence } from "../src/provision-evidence.js";

const scope = {
	userId: "owner",
	threadId: "thread",
	invocationId: "invocation",
};
const recall = {
	recallId: "legacy-recall",
	sourceEventId: "legacy-tool-event",
	invocationId: scope.invocationId,
	threadId: scope.threadId,
	catId: "codex",
	toolName: "search_evidence",
	source: "pull",
	query: "historical query",
	presented: true,
	inspected: false,
	outcome: "ignored",
	resultCount: 0,
	resultStatus: "no_results",
	candidates: [],
	consumed: [],
	reformulated: false,
	fellBackToGrep: false,
	abandoned: false,
	nextGraphResolveAfterRead: false,
	tokenCost: 0,
	timestamp: 1700000000000,
};

function legacyRow(id: string, record: object) {
	return (
		JSON.stringify({
			id,
			payload: JSON.stringify({
				kind: "recall",
				arguments: [
					scope,
					[record],
					{
						trajectory: {
							filesRead: ["docs/F022.md"],
							filesModified: [],
							duration: 12,
						},
					},
				],
			}),
		}) + "\n"
	);
}

test("legacy Recall projections and their receipt commit together and remain idempotent after reopen", async () => {
	const root = await mkdtemp(join(tmpdir(), "legacy-recall-receipts-"));
	const attachment = join(root, "pending-actions.ndjson");
	const privateDatabase = join(root, "private.sqlite");
	const original = legacyRow("legacy-row", recall);
	await writeFile(attachment, original);
	let db = new Database(privateDatabase);
	try {
		provisionEvidence(db);
		db.exec(`CREATE TABLE legacy_recall_action_receipts (
        source_id TEXT PRIMARY KEY, payload_fingerprint TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, invocation_id TEXT NOT NULL
      );
      CREATE TRIGGER fixture_receipt_error BEFORE INSERT ON legacy_recall_action_receipts
      BEGIN SELECT raise(ABORT, 'fixture receipt unavailable'); END`);
		await assert.rejects(
			importPendingRecallActions(db, attachment),
			/fixture receipt unavailable/,
		);
		assert.equal(
			db.prepare("SELECT COUNT(*) FROM recall_events").pluck().get(),
			0,
		);
		assert.equal(
			db.prepare("SELECT COUNT(*) FROM lifecycle_traces").pluck().get(),
			0,
		);
		assert.equal(
			db.prepare("SELECT COUNT(*) FROM task_trajectories").pluck().get(),
			0,
		);
		db.exec("DROP TRIGGER fixture_receipt_error");
		await importPendingRecallActions(db, attachment);
		db.close();

		db = new Database(privateDatabase);
		await importPendingRecallActions(db, attachment);
		assert.deepEqual(
			db.prepare("SELECT query, result_status FROM recall_events").all(),
			[{ query: recall.query, result_status: "no_results" }],
		);
		assert.deepEqual(
			db
				.prepare("SELECT kind FROM lifecycle_traces ORDER BY kind")
				.pluck()
				.all(),
			["unmet_demand", "verification"],
		);
		assert.deepEqual(
			db.prepare("SELECT files_read_json FROM task_trajectories").pluck().all(),
			['["docs/F022.md"]'],
		);
		assert.deepEqual(
			db
				.prepare(
					"SELECT source_id, owner_user_id, thread_id, invocation_id FROM legacy_recall_action_receipts",
				)
				.all(),
			[
				{
					source_id: "legacy-row",
					owner_user_id: scope.userId,
					thread_id: scope.threadId,
					invocation_id: scope.invocationId,
				},
			],
		);
		await writeFile(
			attachment,
			legacyRow("legacy-row", { ...recall, query: "conflicting replay" }),
		);
		await assert.rejects(
			importPendingRecallActions(db, attachment),
			/Conflicting legacy recall action identity/,
		);
		await writeFile(
			attachment,
			legacyRow("other-row", { ...recall, threadId: "other" }),
		);
		await assert.rejects(
			importPendingRecallActions(db, attachment),
			/memory_recall_scope_mismatch/,
		);
		assert.equal(
			db
				.prepare("SELECT COUNT(*) FROM legacy_recall_action_receipts")
				.pluck()
				.get(),
			1,
		);
	} finally {
		db.close();
	}
});
