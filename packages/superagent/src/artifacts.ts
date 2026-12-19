import { createHash } from 'node:crypto';
import { z } from 'zod';
import { audit } from './patrol.js';
import type { SuperagentHost } from './runtime.js';
import { editIndex, records } from './state.js';
import { send } from './work.js';

const text = (max: number) => z.string().trim().min(1).max(max);
const id = text(500);
const revision = z.number().int().nonnegative();
const format = z.enum(['html', 'ppt', 'markdown', 'table', 'receipt']);
const decision = z.enum(['approved', 'changes_requested', 'deferred']);
const reviewKind = z.enum(['plan', 'prototype', 'release']);
const preview = z.union([
  text(240_000),
  z.array(z.object({ title: text(250), text: text(16_000) })).min(1).max(80),
  z.array(z.array(z.string().max(4000)).min(1).max(24)).min(1).max(250),
]);
export const artifactRegistration = z.object({
  title: text(300), sourceRef: id, version: text(200), format,
  summary: z.string().trim().max(4000).optional(), threadId: id.optional(), themeId: id.optional(),
  workId: id.optional(), stageId: id.optional(), checkId: id.optional(), reviewKind: reviewKind.optional(),
  expectedRevision: revision.nullable().optional(), preview,
});
export const artifactDecision = z.object({
  id, version: text(200), expectedRevision: revision, decision, note: z.string().max(4000).optional(),
});
export const artifactLocator = z.object({ id, version: text(200).optional() });
export const artifactResume = artifactDecision.pick({ id: true, version: true, expectedRevision: true });

const reviewReceipt = z.object({ status: decision, by: id, at: z.number(), note: z.string().optional(), messageId: id.optional() });
const versionSchema = artifactRegistration.omit({ preview: true, sourceRef: true, expectedRevision: true }).extend({
  digest: z.string(), updatedAt: z.number(),
  decision: reviewReceipt.optional(), previousDecisions: z.array(reviewReceipt).optional(),
});
const artifactSchema = z.object({ id, sourceRef: id, versions: z.array(versionSchema).min(1) });
type Artifact = z.infer<typeof artifactSchema>;
type Version = z.infer<typeof versionSchema>;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const previewKey = (artifactId: string, version: string) => `artifact-preview:${artifactId}:${hash(version)}`;
const selected = (artifact: Artifact) => artifact.versions.at(-1)!;

function summary(artifact: Artifact, row: Version, storageRevision: number) {
  const { decision: decided, ...version } = row;
  return {
    id: artifact.id, sourceRef: artifact.sourceRef, ...version, revision: storageRevision,
    reviewStatus: decided?.status ?? (row.reviewKind ? row === selected(artifact) ? 'pending' : 'superseded' : undefined),
    ...(decided ? { decidedAt: decided.at, decidedBy: decided.by, note: decided.note, receipt: decided.messageId } : {}),
  };
}

export async function artifacts(host: SuperagentHost) {
  const indexed = await records(host, 'artifact', artifactSchema);
  const rows = await Promise.all(indexed.map(async ({ id }) => host.storage.get(`artifact:${id}`)));
  return rows.flatMap((row) => {
    if (!row) return [];
    const artifact = artifactSchema.parse(row.value);
    return [summary(artifact, selected(artifact), row.revision)];
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function artifactDetail(host: SuperagentHost, input: z.infer<typeof artifactLocator>) {
  const stored = await host.storage.get(`artifact:${input.id}`);
  if (!stored) throw new Error('作品不存在。');
  const artifact = artifactSchema.parse(stored.value);
  const row = input.version === undefined ? selected(artifact) : artifact.versions.find((version) => version.version === input.version);
  if (!row) throw new Error('作品版本不存在。');
  const [content, thread] = await Promise.all([
    host.storage.get(previewKey(artifact.id, row.version)),
    row.threadId ? host.threads.get(row.threadId) : undefined,
  ]);
  const messages = thread ? await host.threads.readMessages(thread.id, { limit: 20 }) : [];
  return {
    artifact: summary(artifact, row, stored.revision), preview: content ? preview.parse(content.value) : null,
    history: artifact.versions.map((version) => summary(artifact, version, stored.revision)).reverse(),
    thread: thread ? { id: thread.id, title: thread.title, link: thread.deepLinkUrl } : null,
    messages: messages.map((message) => ({ id: message.id, at: message.timestamp,
      from: message.sender.kind === 'cat' ? message.sender.catId ?? '成员' : message.sender.kind, text: message.content.slice(0, 4000) })),
  };
}

export async function registerArtifact(
  host: SuperagentHost, input: z.infer<typeof artifactRegistration>, assertCurrent: () => Promise<void>,
) {
  const { sourceRef, preview: content, expectedRevision, ...fields } = input;
  const matches = typeof content === 'string'
    ? fields.format !== 'ppt' && fields.format !== 'table'
    : fields.format === 'ppt' ? content.every((row) => !Array.isArray(row))
      : fields.format === 'table' && content.every(Array.isArray);
  const serialized = JSON.stringify(content);
  if (!matches || Buffer.byteLength(serialized, 'utf8') > 750_000) {
    throw new Error('预览格式与作品类型不符，或预览超过 750 KB。');
  }
  const artifactId = hash(sourceRef);
  const key = `artifact:${artifactId}`;
  const stored = await host.storage.get(key);
  const artifact = stored ? artifactSchema.parse(stored.value) : { id: artifactId, sourceRef, versions: [] };
  const digest = hash(serialized);
  const existing = artifact.versions.find((row) => row.version === fields.version);
  if (existing) {
    const { digest: _digest, updatedAt: _at, decision: _decision, previousDecisions: _history, ...previousFields } = existing;
    if (existing.digest !== digest || JSON.stringify(previousFields) !== JSON.stringify(fields)) {
      throw new Error('该作品版本已有不同内容，请登记新版本。');
    }
    await editIndex(host, 'artifact', artifactId, true);
    return { artifact: summary(artifact, existing, stored!.revision), revision: stored!.revision };
  }
  if ((expectedRevision ?? null) !== (stored?.revision ?? null)) throw new Error('作品已更新，请刷新后登记新版本。');
  if (artifact.versions.length >= 100) throw new Error('该来源的作品版本已达到 100 条。');
  await assertCurrent();
  const contentKey = previewKey(artifactId, fields.version);
  if (!(await host.storage.compareAndSet(contentKey, null, content)).applied) {
    if (JSON.stringify((await host.storage.get(contentKey))?.value) !== serialized) {
      throw new Error('该作品版本已有不同预览，请登记新版本。');
    }
  }
  const row = { ...fields, digest, updatedAt: Date.now() };
  const next = { ...artifact, versions: [...artifact.versions, row] };
  const saved = await host.storage.compareAndSet(key, stored?.revision ?? null, next);
  if (!saved.applied || saved.revision === undefined) throw new Error('作品已更新，请刷新后重试。');
  await editIndex(host, 'artifact', artifactId, true);
  return { artifact: summary(next, row, saved.revision), revision: saved.revision };
}

async function deliverReview(host: SuperagentHost, artifact: Artifact, row: Version, decided = row.decision) {
  if (!decided) return;
  const label = decided.status === 'approved' ? '确认' : decided.status === 'changes_requested' ? '退回修订' : '暂缓';
  const note = decided.note ? `\n意见：${decided.note.slice(0, 1000)}` : '';
  const refs = [artifact.id, artifact.sourceRef, row.version, decided.by, row.threadId, row.stageId, row.checkId].filter((ref): ref is string => Boolean(ref));
  await audit(host, { actor: 'owner', action: `artifact_${decided.status}`, summary: `${label}《${row.title}》版本 ${row.version}${note}`, refs }, decided.at);
  if (!row.threadId || decided.messageId) return;
  if (!(await host.threads.get(row.threadId))) return;
  const receipt = await send(host, row.threadId, `review:${artifact.id}:${hash(row.version)}:${decided.at}`, `${label}《${row.title}》版本 ${row.version}${note}\n作品：${artifact.sourceRef}`);
  const key = `artifact:${artifact.id}`;
  const current = await host.storage.get(key);
  if (!current) return;
  const latest = artifactSchema.parse(current.value);
  await host.storage.compareAndSet(key, current.revision, {
    ...latest,
    versions: latest.versions.map((version) => version.version === row.version ? {
      ...version,
      ...(version.decision?.at === decided.at ? { decision: { ...version.decision, messageId: receipt.messageId } } : {}),
      ...(version.previousDecisions ? { previousDecisions: version.previousDecisions.map((prior) => prior.at === decided.at
        ? { ...prior, messageId: receipt.messageId } : prior) } : {}),
    } : version),
  });
}

export async function decideArtifact(
  host: SuperagentHost, input: z.infer<typeof artifactDecision>, userId: string, assertCurrent: () => Promise<void>,
) {
  const key = `artifact:${input.id}`;
  const stored = await host.storage.get(key);
  if (!stored) throw new Error('作品不存在。');
  const artifact = artifactSchema.parse(stored.value);
  const row = selected(artifact);
  if (input.version !== row.version) throw new Error('该版本已被替换，请先审阅当前版本。');
  const note = input.note?.trim() || undefined;
  if (row.decision) {
    if (row.decision.status !== input.decision || row.decision.by !== userId || row.decision.note !== note) {
      throw new Error('该版本已经审阅，请刷新后核对决定。');
    }
  } else {
    if (!row.reviewKind || stored.revision !== input.expectedRevision) throw new Error('审阅已变化，请刷新后重试。');
    await assertCurrent();
    const at = Math.max(Date.now(), (row.previousDecisions?.at(-1)?.at ?? 0) + 1);
    const decided = { ...row, decision: { status: input.decision, by: userId, at, note } };
    if (!(await host.storage.compareAndSet(key, stored.revision, { ...artifact, versions: [...artifact.versions.slice(0, -1), decided] })).applied) {
      const winner = selected(artifactSchema.parse((await host.storage.get(key))?.value));
      if (winner.version !== input.version || winner.decision?.status !== input.decision || winner.decision.by !== userId || winner.decision.note !== note) {
        throw new Error('审阅已变化，请刷新后重试。');
      }
    }
  }
  const saved = await host.storage.get(key);
  const latest = artifactSchema.parse(saved?.value);
  const approved = latest.versions.find((version) => version.version === input.version)!;
  try {
    await deliverReview(host, latest, approved);
  } catch {
    // Decision is durable. Periodic reconciliation can retry the same receipt key.
  }
  return artifactDetail(host, { id: input.id, version: input.version });
}

export async function resumeArtifactReview(host: SuperagentHost, input: z.infer<typeof artifactResume>, assertCurrent: () => Promise<void>) {
  const key = `artifact:${input.id}`;
  const stored = await host.storage.get(key);
  if (!stored || stored.revision !== input.expectedRevision) throw new Error('审阅已变化，请刷新后重试。');
  const artifact = artifactSchema.parse(stored.value);
  const { decision: deferred, previousDecisions = [], ...row } = selected(artifact);
  if (row.version !== input.version || deferred?.status !== 'deferred') throw new Error('只有当前暂缓版本可恢复审阅。');
  await assertCurrent();
  const next = { ...artifact, versions: [...artifact.versions.slice(0, -1), { ...row, previousDecisions: [...previousDecisions, deferred] }] };
  if (!(await host.storage.compareAndSet(key, stored.revision, next)).applied) throw new Error('审阅已变化，请刷新后重试。');
  return artifactDetail(host, { id: input.id, version: input.version });
}

export async function flushArtifactReviews(host: SuperagentHost) {
  const rows = await records(host, 'artifact', artifactSchema);
  const pending = rows.flatMap((artifact) => artifact.versions.flatMap((row) => row.threadId
    ? [...(row.previousDecisions ?? []), ...(row.decision ? [row.decision] : [])]
      .filter((receipt) => !receipt.messageId).map((receipt) => ({ artifact, row, receipt }))
    : []));
  await Promise.allSettled(pending.slice(0, 8).map(({ artifact, row, receipt }) => deliverReview(host, artifact, row, receipt)));
}
