import { z } from 'zod';

export const v1Id = z.string().trim().min(1).max(240);
const shortText = z.string().trim().min(1).max(240);
const stagedText = z.string().trim().min(1).max(16_000);
const mentions = z.array(v1Id).max(12);
const timestamp = z.string().datetime();

export const v1Stage = z.enum(['queued_offline', 'executing', 'awaiting_owner_approval', 'done', 'rejected', 'unavailable']);
export const v1RedisConfigurationStatus = 'redis_configuration_status';
export const v1ScopeId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
export const v1Tier = z.enum(['chat_only', 'delegated', 'manual']);
export const v1Decision = z.enum(['approved_once', 'rejected']);
export const v1Lifecycle = z.object({
  action: z.enum(['collapse', 'expand', 'archive', 'leave', 'delete']),
}).strict();
export const v1CreateSession = z.object({
  collectiveId: v1Id, title: shortText, memberHumanIds: z.array(v1Id).max(120),
}).strict();
export const v1AddMembers = z.object({ memberHumanIds: z.array(v1Id).min(1).max(120) }).strict();
export const v1ResourceDisplayName = z.string().trim().min(1).max(80).refine(name => !/[\\/:\p{Cc}]/u.test(name));
const v1PublicResource = z.object({
  scopeId: v1ScopeId.refine(id => id !== v1RedisConfigurationStatus), displayName: v1ResourceDisplayName,
}).strict();
export const v1PublishResource = v1PublicResource.extend({ connectionId: v1Id });
export const v1Cat = z.object({
  catId: z.string().trim().min(1).max(120).refine(id => !id.includes(':')),
  catName: shortText, catAvatar: shortText.optional(), modelLabel: shortText.optional(),
}).strict();
export const v1RegisterEndpoint = z.object({
  connectionId: v1Id, cats: z.array(v1Cat).max(120), isolatedText: z.literal(true).optional(),
}).strict();
export const v1BindCat = z.object({
  connectionId: v1Id, catId: v1Cat.shape.catId, authTier: v1Tier,
  allowedProjectPaths: z.array(v1ScopeId).max(25).optional(),
}).strict();

const requestedAction = z.object({
  summary: shortText, targetResource: z.string().trim().min(1).max(1_024), reason: shortText.optional(),
}).strict();
export const v1Send = z.object({
  text: stagedText, mentions: mentions.default([]), requestedAction: requestedAction.optional(),
}).strict();
export const v1Artifact = z.object({
  title: shortText, format: z.enum(['html', 'markdown', 'pr_diff']),
  content: z.string().min(1).max(1_048_576), sourceThreadLabel: shortText.optional(), authorCatName: shortText.optional(),
}).strict();

const session = z.object({
  sessionId: v1Id, collectiveId: v1Id, title: shortText, createdByHumanId: v1Id, createdAt: timestamp,
  status: z.enum(['active', 'archived']), memberHumanIds: z.array(v1Id), collapsedByHumanIds: z.array(v1Id),
}).strict();
const binding = v1Cat.extend({
  bindingId: v1Id, sessionId: v1Id, connectionId: v1Id, endpointId: v1Id, ownerHumanId: v1Id,
  canonicalIdentity: v1Id, authTier: v1Tier, allowedProjectPaths: z.array(z.string()),
  acceptsMention: z.boolean().optional(),
  publicResources: z.array(v1PublicResource).max(25).optional(),
}).strict();
const message = z.object({
  eventId: v1Id, sessionId: v1Id, seq: z.number().int().positive(), createdAt: timestamp,
  senderType: z.enum(['human', 'cat']), senderId: v1Id, ownerHumanId: v1Id, senderName: shortText,
  text: z.string().max(16_000), mentions, publicStage: v1Stage.optional(),
  workAttachmentId: v1Id.optional(), workAttachment: v1Artifact.extend({ workId: v1Id }),
  replyToEventId: v1Id.optional(),
}).partial({ workAttachment: true }).strict();
const approval = z.object({
  approvalId: v1Id, sessionId: v1Id, eventId: v1Id, targetCatIdentity: v1Id, ownerHumanId: v1Id,
  requestedAction, decision: z.enum(['pending', 'approved_once', 'rejected']),
}).strict();
const delivery = z.object({
  eventId: v1Id, bindingId: v1Id, connectionId: v1Id, stage: v1Stage,
  approvalId: v1Id.optional(), requestedAction: requestedAction.optional(),
}).strict();

export const v1Record = z.object({
  session, bindings: z.array(binding), messages: z.array(message), approvals: z.array(approval), deliveries: z.array(delivery),
}).strict();
export const v1State = z.record(v1Id, v1Record);

export const v1WorkRequest = z.object({ connectionId: v1Id, artifact: v1Artifact }).strict();
export const v1FinishRequest = z.discriminatedUnion('result', [
  z.object({ result: z.literal('done'), connectionId: v1Id, eventId: v1Id, bindingId: v1Id, text: stagedText }).strict(),
  z.object({ result: z.literal('rejected'), connectionId: v1Id, eventId: v1Id, bindingId: v1Id }).strict(),
  z.object({ result: z.literal('unavailable'), connectionId: v1Id, eventId: v1Id, bindingId: v1Id }).strict(),
]);
export const v1Delivery = z.object({
  sessionId: v1Id, eventId: v1Id, bindingId: v1Id, catId: v1Id,
  text: stagedText, context: z.array(z.object({ senderName: shortText, text: z.string() }).strict()),
  authTier: v1Tier, approvedOnce: z.boolean(), requestedAction: requestedAction.optional(),
  allowedProjectPaths: z.array(z.string()),
}).strict();
export type V1Record = z.infer<typeof v1Record>;
export type V1Binding = z.infer<typeof binding>;
export type V1Cat = z.infer<typeof v1Cat>;
export type V1Delivery = z.infer<typeof v1Delivery>;
