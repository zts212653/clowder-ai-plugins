import type { PluginMessage, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';

export interface V1WorkSource {
  threads: { get(id: string): Promise<Pick<PluginThreadSummary, 'id' | 'createdBy'> | null> };
  messaging: { get(id: string): Promise<Pick<PluginMessage, 'id' | 'userId' | 'threadId' | 'content' | 'extra'> | null> };
}

export interface V1Host extends Partial<V1WorkSource> {
  readonly external?: { readonly endpoint: string };
  readonly isolatedText?: {
    listEligibleMemberIds(): Promise<readonly string[]>;
    run(input: { catId: string; text: string }, signal?: AbortSignal): Promise<
      { status: 'completed'; text: string } | { status: 'unavailable' }
    >;
  };
  readonly workspaceRead?: {
    readText(input: { worktreeId: string; path: string; expectedRevision?: string; maxBytes?: number }, signal?: AbortSignal): Promise<
      { status: 'available'; text: string; revision: string } | { status: 'unavailable' }
    >;
  };
}

const health = z.object({ callbackAuth: z.object({ backend: z.enum(['redis', 'memory']) }) });

export async function readV1RedisStatus(endpoint: string | undefined, signal: AbortSignal) {
  if (!endpoint || !URL.canParse(endpoint)) return;
  const host = new URL(endpoint);
  if (!['http:', 'https:'].includes(host.protocol) || host.username || host.password) return;
  const response = await fetch(new URL('/api/health', host.origin), {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
  }).catch(() => undefined);
  if (!response?.ok) return;
  const result = health.safeParse(await response.json().catch(() => undefined));
  if (!result.success) return;
  return result.data.callbackAuth.backend === 'redis' ? '此 Café 当前正在使用 Redis。' :
    '此 Café 当前使用内存。公开状态无法确认是否曾写入 Redis 配置。';
}
