import { createHash } from 'node:crypto';
import { profileDispatchSchema } from '@clowder-ai/plugin-memory-contract/profile';
import type { MemoryHostPorts } from '../host-port.js';
import type { ProfileMemoryLifecycleStore, StoredProfileMemoryEntry } from '../profile/ProfileMemoryLifecycleStore.js';
import { readProfileUsage } from '../profile/ProfileUsageReader.js';
import { renderUserCapsuleSection } from '../profile/profile-contract.js';
import { readProfileProvenance } from '../profile/profile-provenance.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

function projectEntry({ path: _path, profileDir: _profileDir, targetPath: _targetPath, ...entry }: StoredProfileMemoryEntry) {
  return entry;
}

export async function dispatchProfile(
  store: ProfileMemoryLifecycleStore,
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  value: unknown,
) {
  const request = profileDispatchSchema.parse(value);
  const { userId: ownerUserId, viewer, threadId, invocationId } = await source.caller();
  if (request.operation === 'profile.read_usage') {
    if (viewer.type !== 'cat') throw new Error('profile_callback_scope_required');
    const input = request.input;
    const { requestId, memoryId, revision, principalKind } = input;
    const eventId = `profile-read-${createHash('sha256')
      .update(JSON.stringify([ownerUserId, viewer.catId, requestId]))
      .digest('hex')}`;
    return storage.runWrite(async () => {
      await source.assertCurrent();
      const { db } = storage;
      return db.transaction(() => {
        const prior = db.prepare('SELECT memory_id, source_revision FROM profile_read_events WHERE event_id = ?')
          .get(eventId) as { memory_id: string; source_revision: string } | undefined;
        if (prior) {
          return prior.memory_id === memoryId && prior.source_revision === revision ? 'recorded' as const : 'conflict' as const;
        }
        db.prepare(`INSERT INTO profile_read_events
          (event_id, owner_user_id, consumer_cat_id, memory_id, source_revision, principal_kind, thread_id, invocation_id, occurred_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          eventId, ownerUserId, viewer.catId, memoryId, revision, principalKind,
          principalKind === 'invocation' ? threadId : null,
          principalKind === 'invocation' ? input.parentInvocationId ?? invocationId : null,
          Date.now(),
        );
        return 'recorded' as const;
      }).immediate();
    });
  }
  if (viewer.type !== 'user') throw new Error('profile_owner_scope_required');
  switch (request.operation) {
    case 'profile.list':
      return store.list(ownerUserId).map(projectEntry);
    case 'profile.get': {
      const entry = store.get(ownerUserId, request.input.memoryId);
      return entry ? projectEntry(entry) : null;
    }
    case 'profile.provenance':
    case 'profile.usage': {
      const entry = store.get(ownerUserId, request.input.memoryId);
      if (!entry) return { outcome: 'not_available' as const };
      if (entry.revision !== request.input.revision) return { outcome: 'stale_revision' as const };
      return request.operation === 'profile.provenance'
        ? { outcome: 'found' as const, coordinates: readProfileProvenance(entry) }
        : { outcome: 'found' as const, usage: readProfileUsage(storage.db, ownerUserId, entry) };
    }
    case 'profile.recover':
      return storage.runWrite(async () => {
        const { memoryId, command } = request.input;
        const evidence = store.getOwnerActionEvidence(ownerUserId, memoryId, command.requestId);
        if (!evidence?.applied || evidence.action !== command.action || evidence.commandDigest !== store.commandDigest(command)) {
          return null;
        }
        if (command.action === 'hard_forget') {
          await source.assertCurrent();
          store.finishHardForgetCleanup(ownerUserId, memoryId, command.requestId);
          return { action: command.action };
        }
        return evidence.revision ? { action: command.action, revision: evidence.revision } : null;
      });
    case 'profile.mutate':
      return storage.runWrite(async () => {
        const { memoryId, command } = request.input;
        if (memoryId === 'capsule' && command.action === 'replace_content') {
          try {
            if (!renderUserCapsuleSection(command.content)) return { outcome: 'invalid_content' as const };
          } catch {
            return { outcome: 'invalid_content' as const };
          }
        }
        await source.assertCurrent();
        const result = command.action === 'replace_content'
          ? store.replaceContent({ ownerUserId, memoryId, command })
          : store.hardForget({ ownerUserId, memoryId, command });
        return result.outcome === 'applied' ? { ...result, entry: projectEntry(result.entry) } : result;
      });
  }
}
