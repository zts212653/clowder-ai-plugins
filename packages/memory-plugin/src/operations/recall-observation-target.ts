// F200: target_match — PG-2 dispatch for consumption detection
import { posix as path } from "node:path";
import type { InvocationToolObservation } from "@clowder-ai/plugin-contract";
import type { TargetRef } from "./recall-observation-correlator.js";

export function targetMatch(
	event: InvocationToolObservation,
	ref: TargetRef,
): boolean {
	const toolInput = event.input;
	switch (event.toolName) {
		case "Read": {
			if (ref.kind !== "doc" && ref.kind !== "passage") return false;
			const filePath = toolInput?.filePath ?? "";
			if (ref.kind === "doc") {
				if (ref.sourcePath !== "" && filePath.includes(ref.sourcePath))
					return true;
				if (ref.anchor && filePath.includes(ref.anchor)) return true;
			}
			return false;
		}
		case "Grep": {
			if (ref.kind !== "doc") return false;
			const grepPath = toolInput?.path ?? "";
			if (grepPath === "") return false;
			if (ref.sourcePath !== "" && grepPath.includes(ref.sourcePath))
				return true;
			if (ref.anchor && grepPath.includes(ref.anchor)) return true;
			return false;
		}
		case "graph_resolve": {
			if (ref.kind !== "doc") return false;
			const resolvedAnchor = event.result?.selectedAnchor;
			if (resolvedAnchor) return resolvedAnchorMatchesDoc(resolvedAnchor, ref);
			const query = toolInput?.query ?? "";
			if (query === "") return false;
			if (
				ref.sourcePath !== "" &&
				(query === ref.sourcePath || ref.sourcePath.includes(query))
			)
				return true;
			if (ref.anchor && (query === ref.anchor || query.includes(ref.anchor)))
				return true;
			return false;
		}
		case "read_session_events":
		case "read_session_digest": {
			if (ref.kind !== "session" && ref.kind !== "invocation") return false;
			const sid = toolInput?.sessionId ?? "";
			const refSid = ref.kind === "session" ? ref.sessionId : ref.sessionId;
			return sid !== "" && sid === refSid;
		}
		case "read_invocation_detail": {
			if (ref.kind !== "invocation") return false;
			const invId = toolInput?.invocationId ?? "";
			return invId !== "" && invId === ref.invocationId;
		}
		case "get_thread_context": {
			if (ref.kind !== "thread") return false;
			const tid = toolInput?.threadId ?? "";
			return tid !== "" && tid === ref.threadId;
		}
		case "command_execution": {
			// F200 HW-4 根因②a: Codex reads docs via shell-wrapped commands
			// (`/bin/zsh -lc "sed -n '1,260p' FILE"`). Parse safe read-only shell
			// file targets and match against doc sourcePath/anchor (same as Read).
			if (ref.kind !== "doc") return false;
			for (const p of event.readPaths ?? []) {
				if (ref.sourcePath !== "" && p.includes(ref.sourcePath)) return true;
				if (ref.anchor && p.includes(ref.anchor)) return true;
			}
			return false;
		}
		default:
			return false;
	}
}

/**
 * F256 expansion attribution is deliberately stricter than legacy F200
 * consumption matching. A fuzzy graph query expresses exploration, not a
 * selected target; only a resolved anchor can advance presented → followed.
 */
export function expansionTargetMatch(
	event: InvocationToolObservation,
	ref: TargetRef,
): boolean {
	const toolInput = event.input;
	switch (event.toolName) {
		case "Read": {
			if (ref.kind !== "doc") return false;
			const filePath = toolInput?.filePath ?? "";
			return exactSourcePathMatch(filePath, ref.sourcePath);
		}
		case "Grep": {
			if (ref.kind !== "doc") return false;
			const grepPath = toolInput?.path ?? "";
			return exactSourcePathMatch(grepPath, ref.sourcePath);
		}
		case "graph_resolve": {
			if (ref.kind !== "doc") return false;
			const resolvedAnchor = event.result?.selectedAnchor;
			return (
				resolvedAnchor !== undefined &&
				resolvedAnchorMatchesDoc(resolvedAnchor, ref)
			);
		}
		case "get_thread_context": {
			if (ref.kind !== "thread") return false;
			const threadId = toolInput?.threadId ?? "";
			return threadId !== "" && threadId === ref.threadId;
		}
		case "command_execution": {
			if (ref.kind !== "doc") return false;
			return (event.readPaths ?? []).some((filePath) =>
				exactSourcePathMatch(filePath, ref.sourcePath),
			);
		}
		default:
			return false;
	}
}

function exactSourcePathMatch(actualPath: string, sourcePath: string): boolean {
	if (actualPath === "" || sourcePath === "") return false;
	const actual = normalizeFilePath(actualPath);
	const source = normalizeFilePath(sourcePath);
	if (actual === "" || source === "") return false;
	if (source.startsWith("/")) return actual === source;
	return actual === source || actual.endsWith(`/${source}`);
}

function normalizeFilePath(value: string): string {
	return path.normalize(value.replaceAll("\\", "/")).replace(/^\.\//, "");
}

function resolvedAnchorMatchesDoc(
	anchor: string,
	ref: Extract<TargetRef, { kind: "doc" }>,
): boolean {
	const normalized = anchor.toLowerCase();
	if (ref.anchor && normalized === ref.anchor.toLowerCase()) return true;
	return ref.sourcePath !== "" && normalized === ref.sourcePath.toLowerCase();
}
