export const passkey = '/PaaS-clowder-ai';
export const organizer = 'PaaS技术开发部';
export const roles = ['architect', 'reviewer', 'designer'] as const;
export type Role = typeof roles[number];
export type Theme = 'white' | 'warm';
export const editions = ['standard', 'gold'] as const;
export type Edition = typeof editions[number];
export const goldProbabilityPercent = 1;
export interface Personalization { recipientHandle: string; userGoal: string; theme: Theme }
export const breeds = ['布偶猫 · Ragdoll', '缅因猫 · Maine Coon', '暹罗猫 · Siamese'] as const;
export type Breed = typeof breeds[number];
export interface Seat { catId: string; role: Role; breed?: Breed; blessing?: string }
export interface Voucher extends Personalization {
  id: string;
  createdAt: number;
  issuedAt?: number;
  /** Set once the workbench was opened automatically after issuance, so refreshes never re-open it. */
  autoOpenedAt?: number;
  edition?: Edition;
  seats: Seat[];
}

export interface Current { assertCurrent(): Promise<void> }
export interface Caller extends Current {
  userId: string; threadId: string; catId: string; originTriggerMessageId?: string;
}
export interface Owner extends Current {
  kind: 'owner-http-request'; pluginInstanceId: string; userId: string; operation: 'read' | 'write';
}
export interface Entry { revision: number; value: unknown }
export interface Storage {
  get(key: string): Promise<Entry | undefined>;
  scan(input: { prefix: string; cursor?: string; count?: number }): Promise<{ cursor: string; entries: Record<string, Entry> }>;
  compareAndSet(key: string, revision: number | null, value: Voucher): Promise<{ applied: boolean }>;
}
interface Route { catId: string; aliases: readonly string[] }
export interface Host {
  pluginInstanceId: string;
  log(level: 'warn', message: string): void;
  storage: Storage;
  threads: {
    get(threadId: string): Promise<{ id: string } | null>;
    getCats(threadId: string): Promise<{
      routableNow: readonly Route[];
      routableNotJoined: readonly Route[];
      // The real Host also reports cats that are currently removed/unreachable.
      notRoutable?: readonly Route[];
    }>;
  };
  members: { list(): Promise<readonly { catId: string; displayName: string; available: boolean; nickname?: string }[]> };
  messaging: {
    get(id: string): Promise<{
      threadId: string; userId: string; content: string; timestamp: number;
      from?: { kind: string; userId?: string };
    } | null>;
    findSent?(input: { threadId: string; idempotencyKey: string }): Promise<{ messageId: string } | null>;
    send?(input: {
      threadId: string;
      idempotencyKey: string;
      payload: {
        provenance: { epistemicStatus: 'inference' | 'user_intent' };
        elements: readonly {
          elementId: string;
          kind: 'text' | 'rich_block';
          payload: Readonly<Record<string, unknown>>;
        }[];
      };
    }): Promise<{ messageId: string; threadId: string }>;
  };
}

export class CampaignError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new CampaignError(400, '请求格式无效。');
}

export function voucherId(value: unknown): string {
  if (typeof value === 'string' && /^paas-[a-f0-9]{32}$/.test(value)) return value;
  throw new CampaignError(400, '凭证编号无效。');
}

export function themeOf(value: unknown, fallback: Theme = 'white'): Theme {
  if (value === undefined) return fallback;
  if (value === 'white' || value === 'warm') return value;
  throw new CampaignError(400, '凭证主题无效。');
}
