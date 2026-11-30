import { replaceDocumentPassages, writeEvidenceItems } from '@clowder-ai/plugin-memory-contract/index-writes';
import { memoryIndexDocumentsCommit } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

export async function dispatchIndexDocuments(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: MemoryHostPorts['memorySource'],
  value: unknown,
) {
  const { input } = memoryIndexDocumentsCommit.parse(value);
  const { viewer } = await source.caller();
  if (viewer.type !== 'user') throw new Error('index_document_owner_scope_required');
  return storage.runWrite(async () => {
    await source.assertCurrent();
    const { db } = storage;
    const current = db.prepare<[string], { source_hash: string | null; source_path: string | null }>(
      'SELECT source_hash,source_path FROM evidence_docs WHERE anchor = ?',
    );
    // The V84 source triggers retire existing vector bindings on the writing
    // connection. They quarantine a generation if its native table is unavailable.
    return db.transaction(() => {
      const committed: string[] = [];
      for (const { item, passages } of input.documents) {
        writeEvidenceItems(db, [item]);
        const row = current.get(item.anchor);
        // Publication triggers can ignore a write when the approved source moved.
        if (row?.source_hash !== (item.sourceHash ?? null) || row.source_path !== (item.sourcePath ?? null)) continue;
        if (passages) replaceDocumentPassages(db, [{ item, passages }]);
        committed.push(item.anchor);
      }
      return { committed };
    })();
  });
}
