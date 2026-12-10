import { createHash } from "node:crypto";
type PushRecallSurface = "session_bootstrap" | "cold_context";

export function deterministicPushRecallId(input: {
	invocationId: string;
	catId: string;
	timestamp: number;
	surface: PushRecallSurface;
}): string {
	return `push-${createHash("sha256")
		.update(
			`${input.invocationId}\0${input.catId}\0${input.surface}\0${input.timestamp}`,
		)
		.digest("hex")}`;
}
