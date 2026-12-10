import assert from "node:assert/strict";
import test from "node:test";
import type {
	InvocationObservedPayload,
	InvocationToolObservation,
} from "@clowder-ai/plugin-contract";
import type { PluginActionContext } from "@clowder-ai/plugin-sdk";
import Database from "better-sqlite3";
import { recordInvocationRecall } from "../src/operations/recall-observation.js";
import { provisionEvidence } from "../src/provision-evidence.js";

const scope = {
	ownerUserId: "owner",
	invocationId: "closed-turn",
	threadId: "thread",
	catId: "codex",
};
const observed = (
	toolName: string,
	time: number,
	extra?: Partial<InvocationToolObservation>,
): InvocationToolObservation => ({
	toolName,
	timestamp: 1700000000000 + time,
	turnIndex: time,
	status: "success",
	...extra,
});

test("active observation privately records legacy attribution, traversals and trajectory with replay and abort safety", async () => {
	const db = new Database(":memory:");
	try {
		provisionEvidence(db);
		db.prepare(
			"INSERT INTO edges (from_anchor, to_anchor, relation) VALUES (?, ?, ?)",
		).run("origin", "F2216", "feature_ref");
		const storage = {
			db,
			runWrite: async <T>(work: () => T | Promise<T>) => work(),
		};
		const caller = {
			...scope,
			userId: scope.ownerUserId,
			assertCurrent: async () => {},
		} as PluginActionContext;
		const references = [
			{ anchor: "F2216", rank: 0, sourcePath: "docs/F2216.md" },
			{ anchor: "F2390", rank: 1, sourcePath: "docs/F2390.md" },
		];
		const search = observed("search_evidence", 1, {
			toolUseId: "read-one",
			input: { query: "find historical scope", mode: "hybrid" },
			result: {
				count: 2,
				status: "counted",
				references,
				relations: [{ from: "origin", to: "F2216", relation: "feature_ref" }],
			},
		});
		const payload: InvocationObservedPayload = {
			...scope,
			events: [
				search,
				observed("search_evidence", 2, {
					toolUseId: "read-two",
					input: { query: "revised" },
					result: { count: 2, references },
				}),
				observed("command_execution", 3, {
					readPaths: ["docs/F2216.md", "docs/F2390.md"],
				}),
				observed("Bash", 4, { searchCommand: true }),
				observed("Edit", 5, { input: { filePath: "docs/F2216.md" } }),
			],
		};
		await assert.rejects(
			recordInvocationRecall(storage, payload, {
				...caller,
				userId: "another",
			}),
			/authority/,
		);
		await assert.rejects(
			recordInvocationRecall(storage, payload, {
				...caller,
				signal: AbortSignal.abort(),
			}),
		);
		assert.equal(
			db.prepare("SELECT COUNT(*) FROM recall_events").pluck().get(),
			0,
		);
		await recordInvocationRecall(storage, payload, caller);
		await recordInvocationRecall(storage, payload, caller);
		const rows = db
			.prepare(`
      SELECT source_event_id, result_count, result_status, attribution_clarity, consumed_json,
             fell_back_to_grep, reformulated, result_set_id FROM recall_events ORDER BY timestamp
    `)
			.all() as {
			source_event_id: string;
			result_count: number;
			result_status: string;
			attribution_clarity: string;
			consumed_json: string;
			fell_back_to_grep: number;
			reformulated: number;
			result_set_id: string;
		}[];
		assert.deepEqual(
			rows.map(({ source_event_id }) => source_event_id),
			["closed-turn:codex:read-one", "closed-turn:codex:read-two"],
		);
		assert.deepEqual(
			rows.map(({ result_count, result_status }) => [
				result_count,
				result_status,
			]),
			[
				[2, "counted"],
				[2, "counted"],
			],
		);
		assert.deepEqual(
			rows.map(({ attribution_clarity, fell_back_to_grep }) => [
				attribution_clarity,
				fell_back_to_grep,
			]),
			[
				["ambiguous", 1],
				["ambiguous", 1],
			],
		);
		assert.deepEqual(
			rows.map(({ reformulated }) => reformulated),
			[1, 0],
		);
		assert.equal(rows[0]?.result_set_id, rows[1]?.result_set_id);
		assert.deepEqual(
			JSON.parse(rows[0]!.consumed_json).map(
				({ anchor }: { anchor: string }) => anchor,
			),
			["F2216", "F2390"],
		);
		assert.deepEqual(
			db
				.prepare(
					"SELECT files_read_json, files_modified_json, duration FROM task_trajectories",
				)
				.all(),
			[
				{
					files_read_json: '["docs/F2216.md","docs/F2390.md"]',
					files_modified_json: '["docs/F2216.md"]',
					duration: 4,
				},
			],
		);
		assert.equal(
			db
				.prepare("SELECT traversal_count FROM edges WHERE to_anchor = 'F2216'")
				.pluck()
				.get(),
			1,
		);
		const denied: InvocationObservedPayload = {
			...payload,
			invocationId: "private",
			events: [
				{ ...search, result: { ...search.result, redacted: true } },
				payload.events[2]!,
			],
		};
		await recordInvocationRecall(storage, denied, {
			...caller,
			invocationId: "private",
		});
		assert.equal(
			db.prepare("SELECT COUNT(*) FROM recall_events").pluck().get(),
			2,
		);
	} finally {
		db.close();
	}
});
