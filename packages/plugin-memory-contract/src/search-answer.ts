import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

export const SEARCH_ANSWER_WRITE = "search.answer.write";
export const answerDigest = (value: unknown): string =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ref = z.string().regex(/^message-search-answer:[a-f0-9]{64}$/);
const producer = z.object({ kind: z.enum(["invocation", "agent_key"]), id, catId: id });
const responseJson = z.string().min(1).max(24000);
const initialPublication = z.discriminatedUnion("state", [
	z.object({ state: z.literal("prepared"), responseJson }),
	z.object({ state: z.literal("failed") }),
]);
export type AnswerProducer = z.infer<typeof producer>;
export const answerProducerKey = (value: AnswerProducer): string =>
	answerDigest([value.kind, value.id, value.catId]);

export const searchAnswerWrite = z.object({
	operation: z.literal(SEARCH_ANSWER_WRITE),
	input: z.discriminatedUnion("kind", [
		z.object({
			kind: z.literal("claim"),
			producer,
			operationId: id,
			targetThreadId: id,
			requestDigest: digest,
			initial: initialPublication.optional(),
		}),
		z.object({ kind: z.literal("complete"), ref, responseJson }),
		z.object({ kind: z.literal("fail"), ref }),
		z.object({ kind: z.literal("bind"), ref, messageId: id, blockId: id }),
		z.object({ kind: z.literal("defer"), ref, pass: z.number().int().positive() }),
		z.object({ kind: z.literal("observe"), ref, messageId: id, blockId: id, responseDigest: digest }),
	]),
});
export type SearchAnswerWrite = z.infer<typeof searchAnswerWrite>;
export const searchAnswerWriteResult = z.discriminatedUnion("status", [
	z.object({ status: z.literal("claimed"), ref, created: z.boolean() }),
	z.object({ status: z.literal("invocation_conflict") }),
	z.object({ status: z.literal("written"), changed: z.boolean() }),
]);
type WriteResult = z.infer<typeof searchAnswerWriteResult>;
export type SearchAnswerWriter = {
	available(): boolean;
	write(owner: string, input: SearchAnswerWrite["input"]): Promise<WriteResult>;
};

interface PublicationDatabase {
	prepare(sql: string): {
		get(...parameters: unknown[]): unknown;
		run(...parameters: unknown[]): { changes: number };
	};
}

/** Execute inside the owning SQLite write transaction. The authenticated caller scopes every mutation. */
export function writeSearchAnswer(
	db: PublicationDatabase,
	owner: string,
	input: SearchAnswerWrite["input"],
): WriteResult {
	switch (input.kind) {
		case "claim": {
			const producerKey = answerProducerKey(input.producer);
			const operationKey = answerDigest([owner, producerKey, input.operationId]);
			const current = db.prepare("SELECT publication_ref FROM message_search_answer_publications WHERE operation_key=? AND owner_user_id=?")
				.get(operationKey, owner) as { publication_ref: string } | undefined;
			if (current) return { status: "claimed", ref: current.publication_ref, created: false };
			const invocation = input.producer.kind === "invocation" ? input.producer.id : null;
			if (invocation && db.prepare("SELECT 1 FROM message_search_answer_publications WHERE owner_user_id=? AND producer_cat_id=? AND invocation_id=?")
				.get(owner, input.producer.catId, invocation)) return { status: "invocation_conflict" };
			const ref = `message-search-answer:${randomBytes(32).toString("hex")}`;
			const state = input.initial?.state ?? "searching";
			const json = input.initial?.state === "prepared" ? input.initial.responseJson : null;
			// Reserve the operation and its initial snapshot together, in the existing recovery round.
			db.prepare(`INSERT INTO message_search_answer_publications
				(publication_ref,operation_key,owner_user_id,producer_key,producer_cat_id,invocation_id,target_thread_id,request_digest,
				created_at,recovery_order,state,response_json,response_digest,failure_code)
				SELECT ?,?,?,?,?,?,?,?,?,COALESCE(MAX(recovery_order),0),?,?,?,?
				FROM message_search_answer_publications WHERE invocation_id IS NOT NULL AND state='prepared'`)
				.run(ref, operationKey, owner, producerKey, input.producer.catId, invocation, input.targetThreadId, input.requestDigest,
					Date.now(), state, json, json === null ? null : answerDigest(JSON.parse(json)), state === "failed" ? "search_unavailable" : null);
			return { status: "claimed", ref, created: true };
		}
		case "complete": {
			const value: unknown = JSON.parse(input.responseJson);
			return { status: "written", changed: db.prepare(`UPDATE message_search_answer_publications
				SET state='prepared',response_json=?,response_digest=? WHERE publication_ref=? AND owner_user_id=? AND state='searching'`)
				.run(input.responseJson, answerDigest(value), input.ref, owner).changes === 1 };
		}
		case "fail":
			return { status: "written", changed: db.prepare(`UPDATE message_search_answer_publications
				SET state='failed',failure_code='search_unavailable' WHERE publication_ref=? AND owner_user_id=? AND state='searching'`)
				.run(input.ref, owner).changes === 1 };
		case "bind": {
			const changed = db.prepare(`UPDATE message_search_answer_publications SET bound_message_id=?,block_id=?
				WHERE publication_ref=? AND owner_user_id=? AND state='prepared' AND bound_message_id IS NULL`)
				.run(input.messageId, input.blockId, input.ref, owner).changes === 1;
			const matches = changed || !!db.prepare(`SELECT 1 FROM message_search_answer_publications
				WHERE publication_ref=? AND owner_user_id=? AND state='prepared' AND bound_message_id=? AND block_id=?`)
				.get(input.ref, owner, input.messageId, input.blockId);
			return { status: "written", changed: matches };
		}
		case "defer":
			return { status: "written", changed: db.prepare(`UPDATE message_search_answer_publications SET recovery_order=?
				WHERE publication_ref=? AND owner_user_id=? AND state='prepared' AND recovery_order<?`)
				.run(input.pass, input.ref, owner, input.pass).changes === 1 };
		case "observe":
			return { status: "written", changed: db.prepare(`UPDATE message_search_answer_publications SET recovery_order=NULL
				WHERE publication_ref=? AND owner_user_id=? AND state='prepared' AND bound_message_id=? AND block_id=?
				AND response_digest=? AND recovery_order IS NOT NULL`)
				.run(input.ref, owner, input.messageId, input.blockId, input.responseDigest).changes === 1 };
	}
}
