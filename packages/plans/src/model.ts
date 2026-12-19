export const PLUGIN_ID = 'official.plans';
export const PLUGIN_CONTRACT_VERSION = '0.4.0-candidate.0';
export const DEFAULT_OWNER_ID = 'owner';
export const IDENTITY_ID = 'plans-coordinator';

export const PLAN_STATES = ['later', 'doing', 'done', 'dropped'] as const;
export type PlanState = (typeof PLAN_STATES)[number];

export const OPEN_STATES: readonly PlanState[] = ['later', 'doing'];

export const STEP_KINDS = [
  'noted',
  'started',
  'done',
  'dropped',
  'reopened',
  'retitled',
  'moved',
  'suspended',
  'resumed',
  'waiting',
  'continued',
  'reminded',
  'checked',
  'imported',
  'sourceCorrected',
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export const ACCEPTANCE_BY = ['self', 'member', 'owner'] as const;
export type AcceptanceBy = (typeof ACCEPTANCE_BY)[number];

export const ACCEPTANCE_STATES = ['pending', 'passed', 'failed'] as const;
export type AcceptanceState = (typeof ACCEPTANCE_STATES)[number];

export type EscalationLevel = 0 | 1 | 2 | 3 | 4;

export interface AcceptanceCheck {
  readonly by: string;
  readonly at: number;
  readonly note?: string;
}

export interface AcceptanceItem {
  readonly id: string;
  readonly entry: string;
  readonly action: string;
  readonly result: string;
  readonly by: AcceptanceBy;
  readonly state: AcceptanceState;
  readonly evidence?: readonly string[];
  readonly checked?: AcceptanceCheck;
}

export interface Step {
  readonly at: number;
  readonly by: string;
  readonly what: StepKind;
  readonly assignee?: string;
  readonly waitingOn?: string;
  readonly where?: string;
  readonly why?: string;
  /** Internal reservation tag while an async start dispatch is in flight. */
  readonly claimId?: string;
}

export interface DispatchArrangement {
  readonly mode: 'new' | 'existing';
  readonly threadId?: string;
  readonly projectPath?: string;
  readonly member?: string;
}

export interface DocumentSource {
  readonly resource: string;
  readonly section?: string;
}

export interface PlanSource {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly doc?: DocumentSource;
}

export interface WaitingState {
  readonly on: string;
  readonly why: string;
  readonly since: number;
  /** Monotonically increasing handoff version for this plan's waiting declarations. */
  readonly seq: number;
  readonly until?: number;
  /** Optional message reference where the waiting handoff was posted. */
  readonly where?: string;
}

export interface PatrolEntry {
  /** Identifies the current wait/work round: `wait:<seq>` or `work:<startedAt>:<lastWorkAt>`. */
  readonly roundKey: string;
  /** Highest escalation tier delivered in this round: 0=none, 1=handler, 2=assignee, 3=createdBy, 4=owner. */
  readonly level: EscalationLevel;
  /** Timestamp when `level` was delivered/reached. */
  readonly lastAt: number;
  /** Optional message id delivered at the latest escalation tier. */
  readonly where?: string;
  /** Optional migration baseline floor so migrated stock escalates cleanly from tier 1 without burst nudges. */
  readonly baselineAt?: number;
}

export interface PatrolBook {
  readonly version: 1;
  readonly updatedAt: number;
  readonly entries: Readonly<Record<string, PatrolEntry>>;
}

export interface LegacyImportMetadata {
  readonly source: 'legacy-backlog';
  readonly legacyItemId: string;
  readonly projectId?: string;
  readonly priority?: string;
  readonly tags?: readonly string[];
  readonly importedAt: number;
}

export interface Plan {
  readonly id: string;
  readonly title: string;
  readonly state: PlanState;
  /** Immutable author who originally noted/imported this plan. */
  readonly createdBy: string;
  /** Origin thread where this plan was noted. */
  readonly homeThreadId?: string;
  /** Working thread where this plan is executed or closed. */
  readonly atThreadId?: string;
  /** Optional workspace/project grouping path. */
  readonly projectPath?: string;
  readonly from: PlanSource;
  /** Explicit responsible assignee for this plan. */
  readonly assignee?: string;
  readonly dispatch?: DispatchArrangement;
  readonly pinned?: boolean;
  readonly description?: string;
  readonly trigger?: string;
  readonly when?: string;
  readonly dependencies?: string;
  readonly waiting?: WaitingState;
  /** Highest waiting handoff sequence number issued for this plan. */
  readonly waitSeq?: number;
  readonly acceptance?: readonly AcceptanceItem[];
  readonly statement?: string;
  readonly legacy?: LegacyImportMetadata;
  /** Internal reservation token while `start()` external dispatch is in flight. */
  readonly pendingStartClaimId?: string;
  readonly trail: readonly Step[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PlansBook {
  readonly schemaVersion: 2;
  readonly updatedAt: number;
  readonly plans: readonly Plan[];
}

export interface PlansConfig {
  readonly stallMinutes: number;
  readonly autoStart: boolean;
  readonly autoStartPerMember: number;
  /** 100 disables quota-based auto-start hold (default); <100 holds when Host reports quotaPercent >= threshold. */
  readonly autoStartQuotaPercent: number;
}

export const DEFAULT_CONFIG: PlansConfig = {
  stallMinutes: 30,
  autoStart: true,
  autoStartPerMember: 3,
  autoStartQuotaPercent: 100,
};

export interface LegacyBacklogAuditEntry {
  readonly id?: string;
  readonly action?: string;
  readonly timestamp?: number;
  readonly detail?: string;
  readonly actor?: {
    readonly id?: string;
    readonly name?: string;
    readonly type?: string;
  };
}

/** Shape compatible with Clowder AI legacy `BacklogItem` records (including historical `projectId`). */
export interface LegacyBacklogItem {
  readonly id: string;
  readonly userId?: string;
  readonly projectId?: string;
  readonly title: string;
  readonly summary?: string;
  readonly priority?: string;
  readonly tags?: readonly string[];
  readonly status?: 'open' | 'suggested' | 'approved' | 'dispatched' | 'done' | string;
  readonly claimedBy?: string;
  readonly dispatchedThreadId?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly audit?: readonly LegacyBacklogAuditEntry[];
}

export class PlansError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PlansError';
    this.status = status;
  }
}

export function parseIsoTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Derived current handler for a `doing` plan: `waiting?.on ?? assignee`. */
export function deriveHandler(plan: Pick<Plan, 'state' | 'waiting' | 'assignee'>): string | undefined {
  if (plan.state !== 'doing') return undefined;
  return plan.waiting?.on ?? plan.assignee;
}
