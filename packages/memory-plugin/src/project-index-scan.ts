import { Worker } from "node:worker_threads";
import type { ScannedEvidence } from "./indexer/interfaces.js";

export function scanProjectDocuments(
	root: string,
	generic: boolean,
	excludes: string[],
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const worker = new Worker(
		new URL("./project-index-scan-worker.js", import.meta.url),
		{
			workerData: { root, generic, excludes },
			execArgv: [],
		},
	);
	return new Promise<ScannedEvidence[]>((resolve, reject) => {
		const cancel = () => {
			void worker.terminate();
			reject(signal.reason);
		};
		signal.addEventListener("abort", cancel, { once: true });
		worker.once("message", resolve);
		worker.once("error", reject);
		worker.once("exit", (code) => {
			signal.removeEventListener("abort", cancel);
			reject(
				new Error(
					"project scan worker exited before returning rows (" + code + ")",
				),
			);
		});
	});
}
