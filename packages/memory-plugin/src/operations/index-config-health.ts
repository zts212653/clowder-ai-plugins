import { readdir, stat } from 'node:fs/promises';
import type { MemoryIndexConfigHealth, MemoryIndexStatusResult } from '@clowder-ai/plugin-memory-contract/maintenance';

export async function evaluateIndexConfigHealth(
  status: MemoryIndexStatusResult,
  passageEmbeddingReady: boolean,
  collections: readonly { id: string; root: string; status?: string }[],
): Promise<MemoryIndexConfigHealth> {
  const passageVectorsSupported = status.passageVectorsReadable && passageEmbeddingReady && !status.generationQuarantined;
  const configWarnings: MemoryIndexConfigHealth['configWarnings'] = [];
  const findings = (await Promise.all(collections.filter(({ status }) => status !== 'archived')
    .map(async ({ id, root }) => {
      const info = await stat(root).catch(() => undefined);
      if (!info) return id + ' (missing)';
      if (!info.isDirectory()) return id + ' (not_directory)';
      const entries = await readdir(root).catch(() => undefined);
      if (!entries) return id + ' (missing)';
      if (entries.length === 0) return id + ' (empty)';
    }))).filter((finding) => finding !== undefined);
  if (findings.length) configWarnings.push({
    code: 'docs_root_suspicious',
    message: 'Collection root paths look broken: ' + findings.join(', ') + '.',
    suggestedAction:
      'Re-bind the collection root to an existing non-empty directory in Memory Center settings, or archive the collection if it is no longer needed.',
  });
  if (status.embedding_model === null) configWarnings.push({
    code: 'embedding_disabled',
    message: 'No embedding model is configured — semantic recall is offline.',
    suggestedAction:
      'Install and start the recommended local embedding service in Memory Center, then rebuild the index.',
  });
  if (status.vectors_count === 0 && status.docs_count > 0) configWarnings.push({
    code: 'vectors_empty',
    message:
      'Documents are indexed (' + status.docs_count + ') but the vector index is empty — semantic recall will not return results.',
    suggestedAction:
      'Run a full reindex (Memory Center → Rebuild Index) to compute vectors for the ingested documents.',
  });
  if (status.edges_count === 0 && status.docs_count > 0) configWarnings.push({
    code: 'graph_empty',
    message:
      'Documents are indexed (' + status.docs_count + ') but the knowledge graph has no edges — graph-aware recall will be limited.',
    suggestedAction:
      'Run graph extraction (Memory Center → Rebuild Index). If edges remain empty after rebuild, check the extractor logs for failures.',
  });
  if (!passageVectorsSupported) configWarnings.push({
    code: 'vec_table_missing',
    message: 'Passage vector table is unavailable (sqlite-vec not loaded or embedding service not ready).',
    suggestedAction:
      'Open the local embedding service controls to start or reinstall it; unsupported platforms will show a platform-specific error.',
  });
  return {
    passageVectorsSupported,
    functionalStatus: configWarnings.length > 0 ? 'degraded' : 'ok',
    configWarnings,
  };
}
