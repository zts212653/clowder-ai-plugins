import { CollectiveServiceError } from './errors.js';
import { requireHumanAuthBinding, requireMembership, resolveSession } from './identity-store.js';
import type { ServiceState } from './state.js';
import type { V1Record } from './v1-model.js';

export const forbidden = () => new CollectiveServiceError('FORBIDDEN', 'This action requires the owner', 403);
export const unavailable = () => new CollectiveServiceError('V1_SESSION_NOT_FOUND', 'Session is unavailable', 404);
export const badMember = () => new CollectiveServiceError('V1_MEMBER_UNAVAILABLE', 'Select available Collective members', 400);

export function requireActiveMembers(state: ServiceState, collectiveId: string, humanIds: readonly string[]) {
  const memberships = Object.values(state.memberships);
  if (!humanIds.every(humanId => memberships.some(member =>
    member.collectiveId === collectiveId && member.humanId === humanId && member.status === 'active',
  ))) throw badMember();
}

export function currentHuman(state: ServiceState, token: string, collectiveId: string) {
  const { human } = resolveSession(state, token);
  requireHumanAuthBinding(state, human.humanId);
  requireMembership(state, collectiveId, human.humanId);
  return human;
}

export function visible<T extends ServiceState>(state: T, sessionId: string, humanId?: string) {
  const record = state.v1Sessions && Object.hasOwn(state.v1Sessions, sessionId) ? state.v1Sessions[sessionId] : undefined;
  if (!record || (humanId !== undefined && !record.session.memberHumanIds.includes(humanId))) throw unavailable();
  return record;
}

export function active(record: Pick<V1Record, 'session'>) {
  if (record.session.status === 'archived') {
    throw new CollectiveServiceError('V1_SESSION_ARCHIVED', 'Archived sessions are read-only', 409);
  }
}
