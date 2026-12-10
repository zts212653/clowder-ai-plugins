import { randomUUID } from "node:crypto";
import type {
	InvocationToolObservation,
	ObservedToolReference,
} from "@clowder-ai/plugin-contract";
import type { MemoryRecallPersistRequest } from "@clowder-ai/plugin-memory-contract/recall";
import { deterministicPushRecallId } from "./recall-observation-push.js";
import {
	expansionTargetMatch,
	targetMatch,
} from "./recall-observation-target.js";

type RecallEvent = MemoryRecallPersistRequest["input"]["events"][number];
type RecallCandidate = {
	anchor: string;
	rank: number;
	targetRef: TargetRef;
	docKind?: string;
};
type ConsumedEntry = RecallEvent["consumed"][number];

export type TargetRef =
	| { kind: "doc"; sourcePath: string; anchor?: string }
	| { kind: "thread"; threadId: string }
	| { kind: "session"; sessionId: string }
	| { kind: "invocation"; sessionId: string; invocationId: string }
	| {
			kind: "passage";
			passageId: string;
			threadId?: string;
			sessionId?: string;
	  };

const MEMORY_TOOLS = new Set([
	"search_evidence",
	"graph_resolve",
	"list_recent",
	"session_bootstrap",
	"cold_context",
]);

const CONSUMED_METHODS = new Set([
	"Read",
	"Grep",
	"graph_resolve",
	"read_session_events",
	"read_session_digest",
	"read_invocation_detail",
	"get_thread_context",
	// F200 HW-4 根因②a: Codex reads docs via shell (`/bin/zsh -lc "sed ... FILE"`)
	// logged as command_execution; targetMatch parses safe read-only shell.
	"command_execution",
]);

const MAX_TOOL_DISTANCE = 20;
const MAX_WALL_CLOCK_MS = 300_000;

export interface RecallObservation extends InvocationToolObservation {
	invocationId: string;
	threadId: string;
	catId: string;
	presentation?: {
		surface: "session_bootstrap" | "cold_context";
		kind: "pointer" | "body";
	};
}

export class RecallEventCorrelator {
	correlateWindow(events: RecallObservation[]): RecallEvent[] {
		const results: RecallEvent[] = [];

		// F200 HW-4 根因③ (砚砚 audit Round 1 Result 3): assign result-set
		// bundles. Same-invocation searches with no downstream consuming event
		// between them share one resultSetId; a downstream read/graph/shell-read
		// closes the bundle (砚砚 P2: shell-read counts as a boundary, else a
		// search→read→search→read coverage task gets mixed into one bundle).
		const bundleByIndex = new Map<number, string>();
		const bundleCandCount = new Map<string, Map<string, number>>();
		{
			const openByInv = new Map<string, string>();
			for (let k = 0; k < events.length; k++) {
				const ev = events[k]!;
				// 云端 codex round4 P1-b: graph_resolve has DUAL identity (MEMORY_TOOLS
				// + CONSUMING_METHOD). It must FIRST close the prior bundle (it consumes
				// prior searches), THEN open its own bundle (it's also a search-like
				// retrieval). Independent `if`s, not `else if` — handle both roles.
				if (this.isConsumingEvent(ev)) {
					openByInv.delete(ev.invocationId);
				}
				if (MEMORY_TOOLS.has(ev.toolName)) {
					let rs = openByInv.get(ev.invocationId);
					if (!rs) {
						rs = randomUUID();
						openByInv.set(ev.invocationId, rs);
					}
					bundleByIndex.set(k, rs);
					const m = bundleCandCount.get(rs) ?? new Map<string, number>();
					const seen = new Set<string>();
					for (const c of this.extractCandidates(ev)) {
						if (!seen.has(c.anchor)) {
							seen.add(c.anchor);
							m.set(c.anchor, (m.get(c.anchor) ?? 0) + 1);
						}
					}
					bundleCandCount.set(rs, m);
					// Dual-id (graph_resolve): own bundle self-closes so a subsequent
					// search starts a fresh bundle, not piggy-back on graph_resolve's
					// (codex P1-b — search→graph_resolve→search must be 3 isolated bundles).
					if (this.isConsumingEvent(ev)) {
						openByInv.delete(ev.invocationId);
					}
				}
			}
		}

		for (let i = 0; i < events.length; i++) {
			const event = events[i]!;
			if (!MEMORY_TOOLS.has(event.toolName)) continue;

			const candidates = this.extractCandidates(event);
			const sameCatWindow = this.buildWindow(events, i, event);
			const consumed = this.findConsumed(
				candidates,
				sameCatWindow,
				targetMatch,
			);
			const reformulated = this.isReformulated(events, i, event);
			const fellBackToGrep = this.hasFellBackToGrep(sameCatWindow);
			const abandoned = consumed.length === 0 && !reformulated;
			const nextGraphResolveAfterRead = this.hasGraphAfterRead(sameCatWindow);
			const pushSurface = event.presentation?.surface;
			const presentationKind = event.presentation?.kind;
			const source = pushSurface ? "push" : "pull";
			const expansionMeta = event.result?.expansion as
				| (Readonly<Record<string, unknown>> & {
						readonly hints: readonly { anchor: string; targetRef: TargetRef }[];
				  })
				| undefined;
			const expansionCandidates = expansionMeta
				? expansionMeta.hints.map((hint, rank) => ({
						anchor: hint.anchor,
						rank,
						targetRef: hint.targetRef,
					}))
				: [];
			const expansionConsumed = this.findConsumed(
				expansionCandidates,
				sameCatWindow,
				expansionTargetMatch,
			);
			// A follow is a downstream tool input that targets the presented hint,
			// not an anchor that merely appeared in another search result. Reuse
			// F200 targetMatch through findConsumed so followed/used attribution has
			// one typed boundary and cannot be inflated by ranked candidates.
			const expansionFollowed = new Set(
				expansionConsumed.map((entry) => entry.anchor),
			);

			const resultSetId = bundleByIndex.get(i);
			let attributionClarity: "clean" | "ambiguous" | undefined;
			if (consumed.length > 0) {
				const counts = resultSetId
					? bundleCandCount.get(resultSetId)
					: undefined;
				const overlapped = counts
					? consumed.some((c) => (counts.get(c.anchor) ?? 0) >= 2)
					: false;
				attributionClarity = overlapped ? "ambiguous" : "clean";
			}

			// F263 P1: derive stable source event identity for retry idempotency.
			// Preferred path: _toolUseId from provider is invocation-local
			// (tool-span-tracker.ts:7-9), namespaced with invocationId+catId.
			// Fallback: composite of event properties that are both stable across
			// retries AND per-event unique. event.turnIndex alone is NOT safe —
			// route layers fall back to 0 when msg.turnIndex is undefined
			// (route-parallel.ts:1126, route-serial.ts:1828), so multiple memory
			// tool calls can share turnIndex=0 → collision → silent data loss.
			// Composite: invocationId:catId:toolName:timestamp:loopIndex
			//   - invocationId+catId scope to the invocation
			//   - toolName+timestamp are stable event properties (same on retry)
			//   - loopIndex (i) disambiguates same-ms same-tool events within one
			//     correlation call; it's deterministic for a given input array
			const rawToolUseId = event.toolUseId;
			const sourceEventId =
				typeof rawToolUseId === "string"
					? `${event.invocationId}:${event.catId}:${rawToolUseId}`
					: `${event.invocationId}:${event.catId}:${event.toolName}:${event.timestamp}:${i}`;

			results.push({
				recallId: pushSurface
					? deterministicPushRecallId({ ...event, surface: pushSurface })
					: randomUUID(),
				sourceEventId,
				catId: event.catId,
				invocationId: event.invocationId,
				threadId: event.threadId,
				toolName: event.toolName as RecallEvent["toolName"],
				source,
				...(pushSurface ? { pushSurface } : {}),
				...(presentationKind ? { presentationKind } : {}),
				presented: presentationKind !== "pointer",
				inspected: consumed.length > 0,
				outcome: consumed.length > 0 ? "used" : "ignored",
				query: this.extractQuery(event),
				mode: event.input?.mode,
				scope: event.input?.scope,
				candidates,
				resultCount:
					event.result?.count ?? (pushSurface ? candidates.length : undefined),
				resultStatus: resultStatus(event.result),
				consumed,
				reformulated,
				fellBackToGrep,
				abandoned,
				nextGraphResolveAfterRead,
				tokenCost: 0,
				timestamp: event.timestamp,
				...(resultSetId ? { resultSetId } : {}),
				...(attributionClarity ? { attributionClarity } : {}),
				...(expansionMeta
					? {
							expansionFunnel: {
								...expansionMeta,
								followed: expansionFollowed.size,
								used: expansionConsumed.length,
							},
						}
					: {}),
			});
		}
		return results;
	}

	/** F200 HW-4 根因③: a real downstream consumption that closes a bundle.
	 * command_execution only counts when it actually read a file (shell-read),
	 * mirroring findConsumed so bundle boundaries match consumption. */
	private isConsumingEvent(ev: RecallObservation): boolean {
		if (!CONSUMED_METHODS.has(ev.toolName)) return false;
		if (ev.toolName === "command_execution") {
			return Boolean(ev.readPaths?.length);
		}
		return true;
	}

	private extractCandidates(event: RecallObservation): RecallCandidate[] {
		return (event.result?.references ?? []).map((c) => ({
			anchor: c.anchor,
			rank: c.rank,
			targetRef: this.inferTargetRef(c),
			docKind: c.docKind,
		}));
	}

	private inferTargetRef(c: ObservedToolReference): TargetRef {
		if (c.passageId) {
			return {
				kind: "passage",
				passageId: c.passageId,
				threadId: c.threadId,
				sessionId: c.sessionId,
			};
		}
		if (c.invocationId && c.sessionId) {
			return {
				kind: "invocation",
				sessionId: c.sessionId,
				invocationId: c.invocationId,
			};
		}
		if (c.sessionId) return { kind: "session", sessionId: c.sessionId };
		if (c.threadId) return { kind: "thread", threadId: c.threadId };
		return { kind: "doc", sourcePath: c.sourcePath ?? "", anchor: c.anchor };
	}

	private buildWindow(
		events: RecallObservation[],
		startIdx: number,
		source: RecallObservation,
	): Array<RecallObservation & { distance: number }> {
		const window: Array<RecallObservation & { distance: number }> = [];
		let sameCatCount = 0;
		for (let j = startIdx + 1; j < events.length; j++) {
			const e = events[j]!;
			if (e.catId !== source.catId) continue;
			if (e.invocationId !== source.invocationId) break;
			sameCatCount++;
			const withinDistance = sameCatCount <= MAX_TOOL_DISTANCE;
			const withinWallClock =
				e.timestamp - source.timestamp <= MAX_WALL_CLOCK_MS;
			if (!withinDistance && !withinWallClock) break;
			window.push({ ...e, distance: sameCatCount });
		}
		return window;
	}

	private findConsumed(
		candidates: RecallCandidate[],
		window: Array<RecallObservation & { distance: number }>,
		matcher: typeof targetMatch,
	): ConsumedEntry[] {
		const consumed: ConsumedEntry[] = [];
		const matched = new Set<string>();

		for (const wEvent of window) {
			if (!CONSUMED_METHODS.has(wEvent.toolName)) continue;

			for (const cand of candidates) {
				if (matched.has(cand.anchor)) continue;
				if (!matcher(wEvent, cand.targetRef)) continue;

				const dwellProxy = this.computeDwell(wEvent, window);
				consumed.push({
					anchor: cand.anchor,
					rank: cand.rank,
					method: wEvent.toolName as ConsumedEntry["method"],
					dwellProxy,
					// F200 HW-4 根因③: consuming event provenance — a positive is no
					// longer an opaque proxy; we know which event + how far.
					consumingEventId: `${wEvent.toolName}@${wEvent.timestamp}`,
					distance: wEvent.distance,
				});
				matched.add(cand.anchor);
				// gpt52 HW-4 review R1 P1: NO inner break for command_execution — one
				// shell event can read multiple files (sed a; sed b), each path
				// matches a distinct candidate. matched.has(anchor) dedups.
				// gpt52 HW-4 review R2 P1: narrow no-break to command_execution ONLY.
				// graph_resolve matcher has pre-existing prefix/substring fuzziness
				// (query="F10" matches both F1 and F10); without break the old single
				// mis-attribution amplifies to multi mis-attribution. Other methods
				// (Read/Grep/graph_resolve) keep the break to bound the blast radius.
				if (wEvent.toolName !== "command_execution") break;
			}
		}
		return consumed;
	}

	private computeDwell(
		readEvent: RecallObservation,
		window: Array<RecallObservation & { distance: number }>,
	): number | undefined {
		for (const e of window) {
			if (e.timestamp > readEvent.timestamp && e.catId === readEvent.catId) {
				return e.timestamp - readEvent.timestamp;
			}
		}
		return undefined;
	}

	private isReformulated(
		events: RecallObservation[],
		idx: number,
		source: RecallObservation,
	): boolean {
		for (let j = idx + 1; j < events.length; j++) {
			const e = events[j]!;
			if (e.catId !== source.catId) continue;
			if (e.invocationId !== source.invocationId) break;
			if (MEMORY_TOOLS.has(e.toolName)) return true;
			break;
		}
		return false;
	}

	private hasFellBackToGrep(
		window: Array<RecallObservation & { distance: number }>,
	): boolean {
		for (const e of window) {
			if (e.toolName !== "Bash") continue;
			if (e.searchCommand) return true;
		}
		return false;
	}

	private hasGraphAfterRead(
		window: Array<RecallObservation & { distance: number }>,
	): boolean {
		let sawRead = false;
		for (const e of window) {
			if (e.toolName === "Read") sawRead = true;
			if (sawRead && e.toolName === "graph_resolve") return true;
		}
		return false;
	}

	private extractQuery(event: RecallObservation): string {
		return event.input?.query ?? "";
	}
}

function resultStatus(
	value: InvocationToolObservation["result"],
): RecallEvent["resultStatus"] {
	if (value?.status) return value.status;
	if (value?.count === 0) return "no_results";
	if ((value?.count ?? 0) > 0) return "counted";
	return value?.merged ? "parser_miss" : "result_unmerged";
}
