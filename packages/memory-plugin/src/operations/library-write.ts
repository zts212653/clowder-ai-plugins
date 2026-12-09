import { libraryWriteDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { ModulePluginHostShape, PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import { libraryVectorSchedule } from '../library/owned-library-vector-rebuild.js';
import { previewLibraryBinding } from '../library/preview-library-binding.js';

export function createLibraryWrite(
  catalog: Pick<
    OwnedLibraryCatalog,
    | 'ownerUserId'
    | 'projectChildRoot'
    | 'rebuildOwnedCollection'
    | 'queueProjectVectorRebuild'
    | 'register'
    | 'runProjectRebuild'
    | 'setArchiveStatus'
    | 'setSensitivity'
    | 'visible'
  >,
  runWrite: <T>(work: () => Promise<T>) => Promise<T>,
  rebuildBuiltin?: (
    collectionId: 'project:cat-cafe' | 'global:methods' | 'domain:personal-memory',
    force: boolean,
    assertCurrent: () => Promise<void>,
  ) => Promise<{ docsIndexed: number; docsSkipped: number } | undefined>,
  schedules?: ModulePluginHostShape['schedules'],
  excludeProjectChild?: (sourceRoot: string, assertCurrent: () => Promise<void>) => Promise<void>,
) {
  const rebuild = async (collectionId: string, force: boolean, actor: PluginActionContext) => {
    const current = () => actor.assertCurrent();
    if (
      collectionId !== 'project:cat-cafe' &&
      collectionId !== 'global:methods' &&
      collectionId !== 'domain:personal-memory'
    ) {
      const rebuilt = await runWrite(() =>
        catalog.rebuildOwnedCollection(actor.userId, collectionId, force, current, schedules !== undefined),
      );
      if (schedules && 'blocked' in rebuilt && !rebuilt.blocked) {
        await schedules.triggerOwn({ contributionId: libraryVectorSchedule }).catch(async () => current());
      }
      return rebuilt;
    }
    const collection = catalog.visible(actor.userId, true, collectionId)[0]?.manifest;
    if (!collection) return { status: 404, error: 'Collection not found' } as const;
    if (collection.status === 'archived')
      return { status: 400, error: 'Archived collection must be restored before rebuild' } as const;
    const apply = async () => {
      await current();
      return rebuildBuiltin?.(collectionId, force, current);
    };
    const result = collectionId === 'project:cat-cafe' ? await catalog.runProjectRebuild(apply) : await apply();
    await current();
    if (!result) return { status: 503, error: 'Memory collection index unavailable' } as const;
    if (collectionId === 'project:cat-cafe' && schedules) {
      await runWrite(async () => {
        await current();
        catalog.queueProjectVectorRebuild();
      });
      await schedules.triggerOwn({ contributionId: libraryVectorSchedule }).catch(async () => current());
    }
    return { indexed: result.docsIndexed, skipped: result.docsSkipped, blocked: false, secretFindings: [] } as const;
  };

  return async (value: unknown, actor?: PluginActionContext) => {
    const request = libraryWriteDispatchSchema.parse(value);
    if (actor?.catId !== 'user' || actor.userId !== catalog.ownerUserId || actor.ownerAuthProvenance !== 'strict')
      return { status: 403, error: 'Owner required' } as const;
    if (request.operation === 'library.bind_dry_run') return previewLibraryBinding(request.input, actor);
    if (request.operation === 'library.rebuild')
      return rebuild(request.input.collectionId, request.input.force === true, actor);
    if (request.operation === 'library.sensitivity') {
      const change = await runWrite(async () => {
        await actor.assertCurrent();
        return catalog.setSensitivity(actor.userId, request.input);
      });
      if ('status' in change || change.direction !== 'narrowing') return change;
      try {
        const rebuilt = await rebuild(request.input.collectionId, true, actor);
        return 'status' in rebuilt ? change : { ...change, reindexTriggered: true as const };
      } catch {
        await actor.assertCurrent();
        return change;
      }
    }
    if (request.operation === 'library.register' && !catalog.visible(actor.userId, true, request.input.id).length) {
      const childRoot = catalog.projectChildRoot(request.input.root);
      if (childRoot) {
        if (!excludeProjectChild) return { status: 503, error: 'Memory project index unavailable' } as const;
        await excludeProjectChild(childRoot, () => actor.assertCurrent());
      }
    }
    return runWrite(async () => {
      await actor.assertCurrent();
      return request.operation === 'library.register'
        ? catalog.register(actor.userId, request.input, () => actor.assertCurrent())
        : catalog.setArchiveStatus(actor.userId, request.input.collectionId, request.operation === 'library.archive');
    });
  };
}
