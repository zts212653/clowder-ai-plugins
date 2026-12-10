import { tasteCueDisplayDispatchSchema, type TasteCueDisplayResult } from '@clowder-ai/plugin-memory-contract/taste';
import type { ModulePluginHostShape, PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import { CanonicalTasteMemoryCueSource } from '../cue/sources/TasteMemoryCueSource.js';
import type { MemoryHostPorts } from '../host-port.js';
import { sourcePathFromTasteAnchor, tasteMemoryId } from '../taste/taste-memory-identity.js';
import type { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import { TasteMemoryReader } from '../taste/TasteMemoryReader.js';
import type { TasteRepository } from '../taste/TasteRepository.js';

export interface TasteCueData {
  owner: string;
  repository: TasteRepository;
  lifecycle: Pick<TasteMemoryLifecycleStore, 'isReadable' | 'sourceDisposition'>;
}

type OriginalCoordinate = { threadId: string; messageId: string };
type ApprovalCoordinate = { proposalId: string; sourcePath: string };
type CueCoordinate = { ownerUserId: string; anchor: string; revision: string };
type Unavailable = Extract<TasteCueDisplayResult, { status: 'not_available' }>;
const unavailable = (invalidationReason?: Unavailable['invalidationReason']): Unavailable =>
  invalidationReason ? { status: 'not_available', invalidationReason } : { status: 'not_available' };

const titleFields = z.object({ takeaway: z.string().optional(), quotes: z.string().array().optional(), when: z.string().optional() });
const cuePayload = z.object({
  vignettes: z.object({ payload: titleFields }).array().optional(),
  vignette: titleFields.extend({ payload: titleFields.optional() }).optional(),
});
const title = (value: string | undefined) => value?.trim().slice(0, 240) || undefined;
const tasteTitle = (payload: z.infer<typeof titleFields>) =>
  title(payload.takeaway) ?? title(payload.quotes?.[0]) ?? title(payload.when);

export function createTasteCueProjection(
  taste: TasteCueData,
  readOriginal: (owner: string, coordinate: ApprovalCoordinate) => Promise<OriginalCoordinate | null>,
) {
  const reader = new TasteMemoryReader(taste.repository, taste.owner, { lifecycle: taste.lifecycle });
  const cues = new CanonicalTasteMemoryCueSource(taste.repository, taste.owner, taste.lifecycle);
  const read = ({ ownerUserId, anchor, revision }: CueCoordinate) =>
    cues.read({ ownerUserId, anchor, expectedRevision: revision });

  return {
    async availability(input: CueCoordinate): Promise<TasteCueDisplayResult> {
      const result = await read(input);
      return result.status === 'ok' ? { status: 'available' } : unavailable(result.invalidationReason);
    },
    async metadata(input: CueCoordinate): Promise<Exclude<TasteCueDisplayResult, { status: 'available' }>> {
      const { ownerUserId, anchor, revision } = input;
      const sourcePath = sourcePathFromTasteAnchor(anchor);
      if (!sourcePath) {
        const current = await read(input);
        if (current.status !== 'ok')
          return unavailable(current.invalidationReason === 'source_corrected' ? 'source_corrected' : undefined);
        const { vignettes, vignette } = cuePayload.parse(current.payload);
        const name = vignettes
          ? title(vignettes.map((item) => tasteTitle(item.payload)).filter(Boolean).join('；'))
          : vignette && (tasteTitle(vignette) ?? (vignette.payload && tasteTitle(vignette.payload)));
        return { status: 'ready', title: name, message: null };
      }
      if (ownerUserId !== taste.owner) return unavailable('scope_revoked');
      const memory = await reader.read({ ownerUserId, sourcePath });
      if (!memory) {
        const status = taste.lifecycle.sourceDisposition(ownerUserId, sourcePath);
        return unavailable(status === 'forgotten' ? 'source_forgotten' : status === 'retired' ? 'source_corrected' : undefined);
      }
      if (memory.revision !== revision) return unavailable('source_corrected');
      const proposalId = memory.payload.proposalId;
      const message = proposalId ? await readOriginal(ownerUserId, { proposalId, sourcePath }) : null;
      return {
        status: 'ready',
        title: tasteTitle(memory.payload),
        memoryId: tasteMemoryId(sourcePath),
        message,
      };
    },
  };
}

export function createTasteCueDisplayDispatch(options: {
  taste: TasteCueData;
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent' | 'canReadThread'>;
  approved?: (owner: string, coordinate: ApprovalCoordinate) => { threadId: string; sourceMessageId?: string | null } | null;
  messaging: Pick<ModulePluginHostShape['messaging'], 'get'>;
}) {
  const { taste, source, approved, messaging } = options;
  const projection = createTasteCueProjection(taste, async (owner, coordinate) => {
    const original = approved?.(owner, coordinate);
    if (!original?.sourceMessageId || !(await source.canReadThread(original.threadId))) return null;
    const message = await messaging.get(original.sourceMessageId);
    return message?.threadId === original.threadId && message.id === original.sourceMessageId && message.userId === owner
      ? { threadId: message.threadId, messageId: message.id }
      : null;
  });
  return async (value: unknown, actor?: PluginActionContext): Promise<TasteCueDisplayResult> => {
    const { input } = tasteCueDisplayDispatchSchema.parse(value);
    if (!actor || actor.catId !== 'user' || (!actor.browserAuthority && actor.ownerAuthProvenance !== 'strict'))
      return unavailable('scope_revoked');
    const caller = await source.caller();
    if (
      caller.viewer.type !== 'user' || !caller.privateOwnerAccess || caller.userId !== taste.owner ||
      caller.userId !== actor.userId || caller.threadId !== actor.threadId || caller.invocationId !== actor.invocationId ||
      !(await source.canReadThread(caller.threadId))
    ) return unavailable('scope_revoked');
    const coordinate = { ownerUserId: caller.userId, anchor: input.anchor, revision: input.revision };
    const result = await projection[input.kind](coordinate);
    await source.assertCurrent();
    return result;
  };
}
