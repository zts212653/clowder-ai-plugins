import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type EntityMemoryOwnerAction, entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { EntityMemoryLifecycleStore } from './EntityMemoryLifecycleStore.js';

type RequestKey = [ownerUserId: string, entityId: string, requestId: string];
type LegacyCommandKey = { ownerUserId: string; lane: 'entity'; memoryId: string; requestId: string };
const legacyReceipt = z.object({
  version: z.literal(1),
  ownerUserId: z.string().min(1),
  lane: z.literal('entity'),
  memoryId: z.string().min(1).max(500),
  requestId: z.string().min(32).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  requestDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  startedAt: z.number().int().nonnegative(),
}).strict();
const exportSchema = z.object({
  v: z.literal(1),
  records: z.record(z.string(), z.discriminatedUnion('status', [
    legacyReceipt.extend({ status: z.literal('pending') }),
    legacyReceipt.extend({
      status: z.literal('applied'),
      completedAt: z.number().int().nonnegative(),
      result: entityOutputSchemas['entity.owner_action'],
    }),
  ])),
}).strict();

export function openEntityOwnerRequests(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_entity_owner_requests (
    owner_user_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    command_digest TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, entity_id, request_id)
  )`);
  const read = db.prepare<RequestKey, string>(
    'SELECT command_digest FROM memory_entity_owner_requests WHERE owner_user_id=? AND entity_id=? AND request_id=?',
  ).pluck();
  const insert = db.prepare<[...RequestKey, string]>(
    'INSERT INTO memory_entity_owner_requests (owner_user_id, entity_id, request_id, command_digest) VALUES (?, ?, ?, ?)',
  );
  return {
    read: (...key: RequestKey) => read.get(...key),
    insert(...row: [...RequestKey, string]) {
      insert.run(...row);
    },
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => JSON.stringify(key) + ':' + canonicalJson(child)).join(',') + '}';
}

export function legacyEntityOwnerRequestDigest(
  [ownerUserId, memoryId, requestId]: RequestKey,
  command: EntityMemoryOwnerAction,
): string {
  return 'sha256:' + createHash('sha256')
    .update(canonicalJson({ ownerUserId, lane: 'entity', memoryId, requestId, command }))
    .digest('hex');
}

function legacyReceiptKey({ ownerUserId, lane, memoryId, requestId }: LegacyCommandKey): string {
  return 'owner-memory-action:' + createHash('sha256').update([ownerUserId, lane, memoryId, requestId].join('\0')).digest('hex');
}

/** Read an explicit receipt export staged in this installation and bind it to copied atomic effect evidence. */
export async function importLegacyEntityOwnerReceipts(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  dataPath: string,
  ownerUserId: string,
  assertCurrent: () => Promise<void>,
) {
  const path = join(dataPath, 'legacy-entity-owner-actions.json');
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return { imported: 0 };
  if (!file.isFile()) throw new Error('legacy_entity_owner_actions_not_regular_file');
  const records = Object.entries(exportSchema.parse(JSON.parse(await readFile(path, 'utf8'))).records);
  const { db } = storage;
  return storage.runWrite(async () => {
    await assertCurrent();
    const store = new EntityMemoryLifecycleStore(db);
    const requests = openEntityOwnerRequests(db);
    const tombstone = db.prepare<[string, string]>(
      'SELECT 1 FROM entity_memory_forget_tombstones WHERE owner_user_id=? AND entity_id=?',
    );
    return db.transaction(() => {
      let imported = 0;
      for (const [key, receipt] of records) {
        const { memoryId, requestId, requestDigest } = receipt;
        if (ownerUserId !== receipt.ownerUserId || key !== legacyReceiptKey(receipt))
          throw new Error('legacy_entity_owner_action_key_or_scope_mismatch');
        const evidence = store.getOwnerActionEvidence(memoryId, ownerUserId, requestId);
        if (!evidence && receipt.status === 'pending') continue;
        if (
          !evidence ||
          (evidence.action === 'hard_forget'
            ? !tombstone.get(ownerUserId, memoryId) || store.get(memoryId)
            : !evidence.revision || !evidence.status)
        ) throw new Error('legacy_entity_owner_action_effect_missing');
        if (receipt.status === 'applied') {
          const { result } = receipt;
          if (
            'error' in result || result.outcome !== 'applied' || result.action !== evidence.action ||
            result.memoryId !== memoryId ||
            (result.action !== 'hard_forget' && (result.revision !== evidence.revision || result.status !== evidence.status))
          ) throw new Error('legacy_entity_owner_action_effect_mismatch');
        }
        const previous = requests.read(ownerUserId, memoryId, requestId);
        if (previous && previous !== requestDigest) throw new Error('legacy_entity_owner_action_digest_conflict');
        if (previous) continue;
        requests.insert(ownerUserId, memoryId, requestId, requestDigest);
        imported++;
      }
      return { imported };
    }).immediate();
  });
}
