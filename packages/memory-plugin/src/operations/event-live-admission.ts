import type { PluginActionContext } from "@clowder-ai/plugin-sdk";
import { z } from "zod";
import type { EventMemoryStore } from "../events/EventMemoryStore.js";
import { detectMagicWords } from "./magic-word-detector.js";

const id = z.string().min(1);
const committedMessage = z
	.object({
		ownerUserId: id,
		threadId: id,
		messageId: id,
		catId: id,
		timestamp: z.number().int().nonnegative(),
		content: z.string(),
	})
	.strict();

/** Live F227 uses the winning queue target and preserves its original high-confidence rule. */
export async function recordEventAdmission(
	store: Pick<EventMemoryStore, "markEvent">,
	value: unknown,
	caller?: PluginActionContext,
) {
	const { ownerUserId, threadId, messageId, catId, timestamp, content } =
		committedMessage.parse(value);
	if (
		!caller ||
		caller.userId !== ownerUserId ||
		caller.threadId !== threadId ||
		caller.invocationId !== messageId ||
		caller.catId !== catId
	)
		throw new Error(
			"Message admission authority does not match the stored input",
		);
	await caller.assertCurrent();
	caller.signal?.throwIfAborted();
	const words = new Set(detectMagicWords(content).map(({ word }) => word));
	const summary = content.length > 200 ? `${content.slice(0, 200)}…` : content;
	let marked = 0;
	for (const type of words) {
		caller.signal?.throwIfAborted();
		if (
			store.markEvent(
				{
					type,
					trigger: "human_brake",
					cat: catId,
					threadId,
					messageId,
					timestamp,
					summary,
					cognitiveTransition: "user_brake",
					relatedHarness: null,
					confidence: "high",
				},
				ownerUserId,
			).inserted
		)
			marked++;
	}
	return { marked };
}
