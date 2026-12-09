import { parentPort, workerData } from "node:worker_threads";
import { CatCafeScanner } from "./indexer/CatCafeScanner.js";
import { GenericRepoScanner } from "./indexer/GenericRepoScanner.js";

const { root, generic, excludes } = workerData as {
	root: string;
	generic: boolean;
	excludes: string[];
};
const scanner = generic
	? new GenericRepoScanner()
	: new CatCafeScanner(excludes);
parentPort!.postMessage(scanner.discover(root));
