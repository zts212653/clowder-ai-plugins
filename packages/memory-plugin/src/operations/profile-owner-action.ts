import { lstat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import {
  profileOwnerActionDispatchSchema,
  type ProfileOwnerActionResult,
} from '@clowder-ai/plugin-memory-contract/profile';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';
import { memoryDirectory } from '../legacy-markdown-import.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import type { ProfileMemoryLifecycleStore } from '../profile/ProfileMemoryLifecycleStore.js';
import {
  LEGACY_PROFILE_CAPSULE_RELATIVE_PATH,
  PROFILE_CAPSULE_RELATIVE_PATH,
  profileUserRelativePath,
  renderUserCapsuleSection,
} from '../profile/profile-contract.js';

type CanonicalAction =
  | Extract<ProfileOwnerActionResult, { error: string }>
  | { outcome: 'applied' | 'replayed'; revision?: string; refreshed?: boolean };

export function createProfileTargetSerializer() {
  const tails = new Map<string, Promise<void>>();
  return function serialize<T>(path: string, run: () => Promise<T>): Promise<T> {
    const key = basename(path) === LEGACY_PROFILE_CAPSULE_RELATIVE_PATH
      ? join(dirname(path), PROFILE_CAPSULE_RELATIVE_PATH)
      : path;
    const current = (tails.get(key) ?? Promise.resolve()).then(run);
    const tail = current.then(() => undefined, () => undefined);
    tails.set(key, tail);
    return current.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  };
}

export function createProfileOwnerAction(
  store: ProfileMemoryLifecycleStore,
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'data' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  options: {
    owner: string;
    serializeTarget: ReturnType<typeof createProfileTargetSerializer>;
    refreshCapsule?: (owner: string) => void;
    refreshIndex: (owner: string, assertCurrent: () => Promise<void>) => Promise<'refreshed' | 'skipped' | 'error'>;
  },
) {
  const { db, runWrite } = storage;
  return async (value: unknown, actor?: Pick<PluginActionContext, 'catId' | 'userId' | 'browserAuthority' | 'signal'>): Promise<ProfileOwnerActionResult> => {
    const { input: { memoryId, command } } = profileOwnerActionDispatchSchema.parse(value);
    if (actor?.catId !== 'user' || actor.browserAuthority !== 'confirmed' || actor.userId !== options.owner)
      return { error: 'not_available' };
    const { userId: owner, viewer, privateOwnerAccess } = await source.caller();
    if (owner !== options.owner || viewer.type !== 'user' || !privateOwnerAccess) return { error: 'not_available' };

    const assertCurrent = async () => {
      actor.signal?.throwIfAborted();
      await source.assertCurrent();
    };
    await assertCurrent();
    const path = store.lockKey(owner, memoryId);
    if (!path) return { error: 'not_available' };

    return options.serializeTarget(path, async () => {
      const { action, requestId } = command;
      const key = [owner, memoryId, requestId] as const;
      const canonical = await runWrite<CanonicalAction>(async () => {
        await assertCurrent();
        const prior = store.getOwnerActionEvidence(...key);
        if (prior && prior.commandDigest !== store.commandDigest(command))
          return { error: 'idempotency_conflict' };
        db.exec(`
          CREATE TABLE IF NOT EXISTS profile_owner_action_refresh (
            owner_user_id TEXT NOT NULL,
            memory_id TEXT NOT NULL,
            request_id TEXT NOT NULL,
            PRIMARY KEY (owner_user_id, memory_id, request_id),
            FOREIGN KEY (owner_user_id, memory_id, request_id)
              REFERENCES profile_memory_owner_action_evidence(owner_user_id, memory_id, request_id)
          ) WITHOUT ROWID
        `);
        const refreshed = Boolean(prior?.applied && db.prepare(`
          SELECT 1 FROM profile_owner_action_refresh
          WHERE owner_user_id = ? AND memory_id = ? AND request_id = ?
        `).get(...key));
        if (!prior?.applied || (!refreshed && action === 'hard_forget')) {
          const target = store.lockKey(owner, memoryId);
          if (!target) return { error: 'not_available' };
          const profileDir = profileUserRelativePath(owner);
          const pathFromRoot = relative(storage.data.dataDir, target).replaceAll('\\', '/');
          if (!pathFromRoot.startsWith(profileDir + '/')) throw new Error('Profile target is outside the owner directory');
          await memoryDirectory(storage.data.dataDir, pathFromRoot.slice(0, pathFromRoot.lastIndexOf('/')), false);
          if (action === 'hard_forget') await memoryDirectory(storage.data.dataDir, profileDir + '/provenance', false);
          const paths = memoryId === 'capsule'
            ? [PROFILE_CAPSULE_RELATIVE_PATH, LEGACY_PROFILE_CAPSULE_RELATIVE_PATH].map((file) => join(dirname(target), file))
            : [target];
          for (const candidate of paths) {
            const stat = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return undefined;
              throw error;
            });
            if (stat && !stat.isFile()) throw new Error('Profile target is not a regular file');
          }
          await assertCurrent();
        }
        if (prior?.applied) {
          if (!refreshed && action === 'hard_forget') store.finishHardForgetCleanup(...key);
          return { outcome: 'replayed', revision: prior.revision, refreshed };
        }
        if (memoryId === 'capsule' && action === 'replace_content') {
          try {
            if (!renderUserCapsuleSection(command.content)) return { error: 'invalid_content' };
          } catch {
            return { error: 'invalid_content' };
          }
        }
        const result = action === 'replace_content'
          ? store.replaceContent({ ownerUserId: owner, memoryId, command })
          : store.hardForget({ ownerUserId: owner, memoryId, command });
        if (result.outcome === 'applied') return { outcome: 'applied', revision: result.entry.revision };
        if (result.outcome === 'forgotten') return { outcome: 'applied' };
        return { error: result.outcome };
      });
      if ('error' in canonical) return canonical;
      if (!canonical.refreshed) {
        await assertCurrent();
        options.refreshCapsule?.(owner);
        if (await options.refreshIndex(owner, assertCurrent) === 'error') return { error: 'mutation_unavailable' };
        await runWrite(async () => {
          await assertCurrent();
          db.prepare('INSERT INTO profile_owner_action_refresh VALUES (?, ?, ?)').run(...key);
        });
      }
      await assertCurrent();
      if (action === 'replace_content') {
        if (!canonical.revision) throw new Error('Applied Profile replacement has no revision');
        return { action, outcome: canonical.outcome, memoryId, revision: canonical.revision, status: 'active' };
      }
      return {
        action, outcome: canonical.outcome, memoryId,
        forgetScope: {
          canonicalMemory: 'deleted', derivedProjections: 'invalidated',
          originalSource: 'preserved', immutableAudit: 'retained',
        },
      };
    });
  };
}
