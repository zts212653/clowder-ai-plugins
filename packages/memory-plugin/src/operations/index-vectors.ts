import { memoryIndexVectorsCommit, memoryIndexVectorsFinish, memoryIndexVectorsMaintain, memoryIndexVectorsPrepare } from '@clowder-ai/plugin-memory-contract/maintenance';
import { commitIndexVectors, finishIndexVectors, maintainIndexVectors, prepareIndexVectors } from '@clowder-ai/plugin-memory-contract/vector-writes';
import type { MemoryHostPorts } from '../host-port.js';
import { loadMemoryVectorExtension, type openMemoryStorage } from '../open-memory-storage.js';

export async function dispatchIndexVectorsCommit(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
) {
  const operation = (value as { operation?: unknown }).operation;
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner) throw new Error('vector_index_owner_required');
  const { db } = storage;
  const write = <T>(apply: () => T) => storage.runWrite(async () => {
    await source.assertCurrent();
    if (operation !== 'index.vectors.finish' && !loadMemoryVectorExtension(db)) {
      throw new Error('native_vector_writer_unavailable');
    }
    return apply();
  });
  switch (operation) {
    case 'index.vectors.maintain': {
      const { input } = memoryIndexVectorsMaintain.parse(value);
      return write(() => maintainIndexVectors(db, input));
    }
    case 'index.vectors.finish': {
      const { input } = memoryIndexVectorsFinish.parse(value);
      return write(() => finishIndexVectors(db, input));
    }
    case 'index.vectors.prepare': {
      const { input } = memoryIndexVectorsPrepare.parse(value);
      return write(() => prepareIndexVectors(db, input));
    }
    default: {
      const { input } = memoryIndexVectorsCommit.parse(value);
      return write(() => commitIndexVectors(db, input));
    }
  }
}
