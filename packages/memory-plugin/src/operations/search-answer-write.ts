import { searchAnswerWrite, writeSearchAnswer } from '@clowder-ai/plugin-memory-contract/search-answer';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

export async function dispatchSearchAnswerWrite(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  value: unknown,
) {
  const { input } = searchAnswerWrite.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user') throw new Error('search_answer_owner_required');
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return db.transaction(() => writeSearchAnswer(db, userId, input)).immediate();
  });
}
