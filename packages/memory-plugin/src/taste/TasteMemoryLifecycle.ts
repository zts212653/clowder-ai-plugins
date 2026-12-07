import type {
  TasteMemoryOwnerAction,
  TasteMutationError,
  TasteMutationReceipt,
} from '@clowder-ai/plugin-memory-contract/taste';
import type { openMemoryStorage } from '../open-memory-storage.js';
import type { TasteMemoryLifecycleStore, TasteOwnerActionEvidence } from './TasteMemoryLifecycleStore.js';
import {
  isTastePublicationIndeterminateError,
  TasteMemoryMutationError,
  type TasteMemoryProjectionResult,
  type TasteMemoryProjectionWriter,
} from './TasteMemoryProjectionWriter.js';

export class TasteMemoryLifecycle {
  constructor(
    private readonly deps: {
      store: TasteMemoryLifecycleStore;
      writer: TasteMemoryProjectionWriter;
      storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'runWrite'>;
      invalidateDerived: (input: { ownerUserId: string; sourcePath: string }) => Promise<void>;
    },
  ) {}

  async apply(
    ownerUserId: string,
    memoryId: string,
    sourcePath: string,
    command: TasteMemoryOwnerAction,
  ) {
    const commandDigest = this.deps.store.commandDigest(command);
    let evidence = this.deps.store.getOwnerActionEvidence(ownerUserId, sourcePath, command.requestId);
    if (evidence && evidence.commandDigest !== commandDigest) return rejected('idempotency_conflict');
    if (evidence?.applied) return this.appliedEvidence(ownerUserId, memoryId, sourcePath, command, evidence);
    if (!evidence) {
      const prepared = await this.prepareEvidence(ownerUserId, memoryId, sourcePath, command);
      if ('error' in prepared) return rejected(prepared.error);
      evidence = prepared;
    }
    return this.applyPrepared(ownerUserId, memoryId, sourcePath, command, commandDigest, evidence);
  }

  private async appliedEvidence(
    ownerUserId: string,
    memoryId: string,
    sourcePath: string,
    command: TasteMemoryOwnerAction,
    evidence: TasteOwnerActionEvidence,
  ) {
    await this.deps.invalidateDerived({ ownerUserId, sourcePath });
    if (command.action === 'hard_forget') {
      return { status: 'applied' as const, receipt: forgottenReceipt(memoryId) };
    }
    if (!evidence.revision || !evidence.status) throw new Error('Applied Taste action evidence is incomplete');
    return {
      status: 'applied' as const,
      receipt: projectReceipt(memoryId, command.action, evidence.revision, evidence.status),
    };
  }

  private async prepareEvidence(
    ownerUserId: string,
    memoryId: string,
    sourcePath: string,
    command: TasteMemoryOwnerAction,
  ): Promise<TasteOwnerActionEvidence | { error: TasteMutationError }> {
    let current: Awaited<ReturnType<TasteMemoryProjectionWriter['readCurrent']>>;
    try {
      current = await this.deps.writer.readCurrent(sourcePath);
    } catch (error) {
      if (error instanceof TasteMemoryMutationError) return { error: error.code };
      throw error;
    }
    if (!current) return { error: 'not_available' };
    if (current.revision !== command.expectedRevision) return { error: 'stale_revision' };
    if (command.action !== 'hard_forget' && current.status !== 'active') return { error: 'not_available' };
    if (
      command.action === 'confirm_takeaway' &&
      !this.hasCandidate(ownerUserId, sourcePath, current.revision, command)
    ) {
      return { error: 'candidate_unavailable' };
    }
    return this.deps.storage.runWrite(() => this.deps.store.prepareAction({
      ownerUserId,
      sourcePath,
      memoryId,
      command,
      currentStatus: current.status,
      currentRevision: current.revision,
    }));
  }

  private hasCandidate(
    ownerUserId: string,
    sourcePath: string,
    currentRevision: string,
    command: Extract<TasteMemoryOwnerAction, { action: 'confirm_takeaway' }>,
  ): boolean {
    const candidate = this.deps.store.candidateFor(ownerUserId, sourcePath, currentRevision);
    return candidate?.candidateRevision === command.candidateRevision;
  }

  private async applyPrepared(
    ownerUserId: string,
    memoryId: string,
    sourcePath: string,
    command: TasteMemoryOwnerAction,
    commandDigest: string,
    evidence: TasteOwnerActionEvidence,
  ) {
    let projection: TasteMemoryProjectionResult;
    try {
      projection = await this.deps.writer.apply({
        ownerUserId,
        sourcePath,
        command,
        ...(evidence.revision ? { knownTargetRevision: evidence.revision } : {}),
        recordTargetRevision: (revision) =>
          this.deps.storage.runWrite(() => this.deps.store.recordTargetRevision({
            ownerUserId,
            sourcePath,
            requestId: command.requestId,
            commandDigest,
            targetRevision: revision,
          })),
      });
    } catch (error) {
      if (isTastePublicationIndeterminateError(error)) throw error;
      await this.deps.storage.runWrite(() =>
        this.deps.store.rollbackPrepared(ownerUserId, sourcePath, command.requestId, commandDigest),
      );
      if (error instanceof TasteMemoryMutationError) return rejected(error.code);
      throw error;
    }
    await this.deps.storage.runWrite(() => this.deps.store.completeAction({
      ownerUserId,
      sourcePath,
      memoryId,
      command,
      resultRevision: projection.revision,
      resultStatus: projection.status,
    }));
    const receipt = projectReceipt(memoryId, command.action, projection.revision, projection.status);
    await this.deps.invalidateDerived({ ownerUserId, sourcePath });
    return { status: 'applied' as const, receipt };
  }

  async recover(
    ownerUserId: string,
    memoryId: string,
    sourcePath: string,
    command: TasteMemoryOwnerAction,
  ): Promise<TasteMutationReceipt | null> {
    const evidence = this.deps.store.getOwnerActionEvidence(ownerUserId, sourcePath, command.requestId);
    if (
      !evidence?.applied ||
      evidence.action !== command.action ||
      evidence.commandDigest !== this.deps.store.commandDigest(command)
    ) {
      return null;
    }
    await this.deps.invalidateDerived({ ownerUserId, sourcePath });
    if (command.action === 'hard_forget') return forgottenReceipt(memoryId);
    if (!evidence.revision || !evidence.status) return null;
    return projectReceipt(memoryId, command.action, evidence.revision, evidence.status);
  }
}

function projectReceipt(
  memoryId: string,
  action: TasteMemoryOwnerAction['action'],
  revision: string | null,
  status: 'active' | 'retired' | 'forgotten',
): TasteMutationReceipt {
  if (action === 'hard_forget' || status === 'forgotten') return forgottenReceipt(memoryId);
  if (!revision) throw new Error(`Taste ${action} completed without a revision`);
  return { action, memoryId, revision, status };
}

function forgottenReceipt(memoryId: string): TasteMutationReceipt {
  return {
    action: 'hard_forget',
    memoryId,
    forgetScope: {
      canonicalMemory: 'deleted',
      derivedProjections: 'invalidated',
      originalSource: 'preserved',
      immutableAudit: 'retained',
    },
  };
}

function rejected(error: TasteMutationError) {
  return { status: 'rejected' as const, error };
}
