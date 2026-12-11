import { tasteBrowseDispatchSchema, tasteBrowseOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import type Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../host-port.js';
import { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import type { TasteMemoryReadResult } from '../taste/TasteMemoryReader.js';
import { FileTasteRepository } from '../taste/TasteRepository.js';
import { readTasteMemoryById, visibleTasteMemories } from '../taste/taste-browse-reader.js';
import { tasteMemoryId } from '../taste/taste-memory-identity.js';

export function createTasteDispatch(
  db: Database.Database,
  projectRoot: string | undefined,
  source: MemoryHostPorts['memorySource'],
  privateRoot?: string,
  localPublicRoot?: string,
) {
  const repository = new FileTasteRepository(projectRoot, privateRoot, localPublicRoot);
  const lifecycle = new TasteMemoryLifecycleStore(db);
  return async (value: unknown) => {
    const request = tasteBrowseDispatchSchema.parse(value);
    const { userId: owner, viewer, privateOwnerAccess = false } = await source.caller();
    if (viewer.type !== 'user') throw new Error('taste_owner_scope_required');
    if (request.operation === 'taste.publication_status') {
      const published = repository.localPublicRoot() ? true : Boolean(await repository.publishedSnapshot());
      await source.assertCurrent();
      return published ? 'published' : 'not_published';
    }
    const project = (entry: TasteMemoryReadResult) => ({
      ...entry,
      takeawayCandidate: lifecycle.candidateFor(owner, entry.sourcePath, entry.revision),
    });
    if (request.operation === 'taste.list') {
      return (await visibleTasteMemories(repository, owner, privateOwnerAccess, lifecycle)).map(project);
    }
    if (request.operation === 'taste.search') {
      const { query, depth, limit } = request.input;
      const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const memories = await visibleTasteMemories(repository, owner, privateOwnerAccess, lifecycle);
      await source.assertCurrent();
      const matches = memories.filter(({ payload }) => {
        const text = [payload.takeaway, payload.scene, ...payload.quotes, ...payload.tags]
          .filter(Boolean).join('\n').toLocaleLowerCase();
        return terms.every((term) => text.includes(term));
      }).slice(0, limit + 1);
      const results = matches.slice(0, limit).map(({ sourcePath, revision, payload }) => {
        const id = tasteMemoryId(sourcePath);
        return {
          id,
          title: (payload.takeaway || payload.quotes[0] || '品味 · 原话没有记录下来').slice(0, 160),
          snippet: (depth === 'raw' ? payload.quotes.join('\n') : payload.scene).slice(0, 480),
          displayType: '品味',
          authority: null,
          updatedAt: payload.when,
          destination: { kind: 'taste', id, revision },
          graph: null,
        };
      });
      return tasteBrowseOutputSchemas['taste.search'].parse({
        type: 'memory', status: 'ready', results, hasMore: matches.length > limit,
      });
    }
    const { memoryId } = request.input;
    if (request.operation === 'taste.action_source') {
      const known = lifecycle.sourcePathForMemoryId(owner, memoryId);
      if (known) return privateOwnerAccess || known.startsWith('docs/taste/vignettes/') ? known : null;
    }
    const entry = await readTasteMemoryById(repository, owner, privateOwnerAccess, memoryId, lifecycle);
    if (request.operation === 'taste.action_source') return entry?.sourcePath ?? null;
    return entry ? project(entry) : null;
  };
}
