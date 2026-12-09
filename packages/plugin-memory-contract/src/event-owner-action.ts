import { z } from "zod";
import { eventCorrectionCaptureInputSchema } from "./proposals-event.js";

const { expectedRevision, clientRequestId, suggestedPatch } =
	eventCorrectionCaptureInputSchema.shape;
const parameters = { expectedRevision, requestId: clientRequestId };

export const eventOwnerActionCommandSchema = z.discriminatedUnion("action", [
	z
		.object({
			action: z.literal("correct"),
			...parameters,
			patch: suggestedPatch,
		})
		.strict(),
	z.object({ action: z.literal("retire"), ...parameters }).strict(),
	z
		.object({
			action: z.literal("hard_forget"),
			...parameters,
			confirmed: z.literal(true),
		})
		.strict(),
]);

const input = z
	.object({
		eventId: z.string().min(1),
		command: eventOwnerActionCommandSchema,
	})
	.strict();

export const eventOwnerActionDispatchSchema = z.discriminatedUnion(
	"operation",
	[
		z
			.object({
				operation: z.literal("event.owner_action"),
				input: input.extend({ updatedAt: z.number().finite() }),
			})
			.strict(),
		z
			.object({ operation: z.literal("event.owner_action_recover"), input })
			.strict(),
	],
);

const receipt = {
	outcome: z.enum(["applied", "replayed"]),
	memoryId: z.string().min(1),
};
const eventOwnerActionReceiptSchema = z.discriminatedUnion("action", [
	z
		.object({
			...receipt,
			action: z.literal("correct"),
			revision: expectedRevision,
			status: z.enum(["active", "retired"]),
		})
		.strict(),
	z
		.object({
			...receipt,
			action: z.literal("retire"),
			revision: expectedRevision,
			status: z.enum(["active", "retired"]),
		})
		.strict(),
	z
		.object({
			...receipt,
			action: z.literal("hard_forget"),
			forgetScope: z
				.object({
					canonicalMemory: z.literal("deleted"),
					derivedProjections: z.literal("invalidated"),
					originalSource: z.literal("preserved"),
					immutableAudit: z.literal("not_applicable"),
				})
				.strict(),
		})
		.strict(),
]);

export const eventOwnerActionResultSchemas = {
	"event.owner_action": z.union([
		eventOwnerActionReceiptSchema,
		z
			.object({
				error: z.enum([
					"not_available",
					"stale_revision",
					"source_unavailable",
					"idempotency_conflict",
					"mutation_unavailable",
				]),
			})
			.strict(),
	]),
	"event.owner_action_recover": eventOwnerActionReceiptSchema
		.and(z.object({ outcome: z.literal("applied") }))
		.nullable(),
};
export type EventOwnerActionDispatch = z.infer<
	typeof eventOwnerActionDispatchSchema
>;
