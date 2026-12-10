import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

import { memorySqliteBinding } from './open-memory-storage.js';
import { readTastePullRecallRows } from './taste/taste-pull-recall-rows.js';

if (parentPort) {
  const db = new Database(workerData.path as string, { nativeBinding: memorySqliteBinding(), readonly: true, fileMustExist: true });
  let rows: ReturnType<typeof readTastePullRecallRows>;
  try {
    rows = readTastePullRecallRows(db);
  } finally {
    db.close();
  }
  parentPort.postMessage(rows);
}
