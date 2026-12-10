import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { memoryRecallPersistRequest } from "@clowder-ai/plugin-memory-contract/recall";
import type Database from "better-sqlite3";
import { z } from "zod";
import { writeRecallBatch } from "./recall-write.js";

const id = z.string().min(1);
const coordinate = z
	.object({ userId: id, threadId: id, invocationId: id })
	.strict();
const envelope = z.object({ id, payload: z.string().min(1) }).strict();
const legacyRecall = z
	.object({
		kind: z.literal("recall"),
		arguments: z.union([
			z.tuple([coordinate, z.array(z.unknown())]),
			z.tuple([
				coordinate,
				z.array(z.unknown()),
				memoryRecallPersistRequest.shape.input.omit({ events: true }).nullish(),
			]),
		]),
	})
	.strict();

/** Replay the Host-staged static legacy attachment into this installation's private evidence. */
export async function importPendingRecallActions(
	db: Database.Database,
	path: string,
) {
	if (!isAbsolute(path) || !(await lstat(path)).isFile())
		throw new Error("Invalid legacy action attachment");
	db.exec(`CREATE TABLE IF NOT EXISTS legacy_recall_action_receipts (
    source_id TEXT PRIMARY KEY, payload_fingerprint TEXT NOT NULL, owner_user_id TEXT NOT NULL,
    thread_id TEXT NOT NULL, invocation_id TEXT NOT NULL
  )`);
	const find = db
		.prepare(
			"SELECT payload_fingerprint FROM legacy_recall_action_receipts WHERE source_id = ?",
		)
		.pluck();
	const remember = db.prepare(
		"INSERT INTO legacy_recall_action_receipts VALUES (?, ?, ?, ?, ?)",
	);
	const apply = db.transaction((line: string) => {
		const row = envelope.parse(JSON.parse(line));
		const fingerprint = createHash("sha256").update(row.payload).digest("hex");
		const prior = find.get(row.id);
		if (prior === fingerprint) return;
		if (prior !== undefined)
			throw new Error("Conflicting legacy recall action identity");
		const {
			arguments: [scope, events, projections],
		} = legacyRecall.parse(JSON.parse(row.payload));
		const { input } = memoryRecallPersistRequest.parse({
			operation: "recall.persist",
			input: { ...projections, events },
		});
		if (
			input.events.some(
				(event) =>
					event.invocationId !== scope.invocationId ||
					event.threadId !== scope.threadId,
			)
		) {
			throw new Error("memory_recall_scope_mismatch");
		}
		writeRecallBatch(db, input);
		remember.run(
			row.id,
			fingerprint,
			scope.userId,
			scope.threadId,
			scope.invocationId,
		);
	});
	const stream = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const line of lines) apply.immediate(line);
	} finally {
		lines.close();
		stream.destroy();
	}
}
