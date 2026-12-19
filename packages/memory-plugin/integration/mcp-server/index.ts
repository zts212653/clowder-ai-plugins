import { buildCanonicalToolRegistry } from './canonical-tool-registry.js';
import { collab } from './tools/authoring.js';
import { eventMemoryTools } from './tools/event-memory-tools.js';
import { readMemoryTools } from './tools/read-memory-tools.js';
import { rememberTools } from './tools/remember-tool.js';
import { recallMetricsTools } from './tools/recall-metrics-tool.js';
import { evidenceTools } from './tools/evidence-tools.js';
import { libraryLifecycleTools } from './tools/library-lifecycle-tools.js';
import { perspectiveTools } from './tools/perspective-tools.js';
import { searchEvidenceWatcherContract } from './tools/memory-find-watcher.js';
import { withMemoryReadPolicy } from './tools/memory-read-access.js';

export const tools = buildCanonicalToolRegistry({
  collab: [...collab, ...eventMemoryTools],
  memory: [...readMemoryTools, ...rememberTools, ...recallMetricsTools, ...evidenceTools,
    ...libraryLifecycleTools, ...perspectiveTools],
  signals: [], limb: [], audio: [],
});
export const watcher = { cat_cafe_search_evidence: searchEvidenceWatcherContract };
export const run = withMemoryReadPolicy;
