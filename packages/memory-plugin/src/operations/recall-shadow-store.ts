const MAX_WINDOWS = 32;
type Scope = { ownerUserId: string; threadId: string; invocationId: string; catId: string };
export type ShadowRank = readonly { anchor: string; shadowRank: number }[];

function scopeKey({ ownerUserId, threadId, invocationId, catId }: Scope) {
  return JSON.stringify([ownerUserId, threadId, invocationId, catId]);
}

function resultKey(scope: string, anchors: readonly string[]) {
  return JSON.stringify([scope, anchors.slice(0, 8)]);
}

/** Hold the comparison ranking until its own invocation's bounded observations arrive. */
export function createRecallShadowStore() {
  const entries = new Map<string, { scope: string; rankings: ShadowRank[] }>();
  return {
    record(scope: Scope, anchors: readonly string[], ranking: ShadowRank) {
      const owner = scopeKey(scope);
      const key = resultKey(owner, anchors);
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= MAX_WINDOWS) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entry = { scope: owner, rankings: [] };
        entries.set(key, entry);
      }
      if (entry.rankings.length < MAX_WINDOWS) entry.rankings.push(ranking);
    },
    lookup(scope: Scope) {
      const owner = scopeKey(scope);
      const offsets = new Map<string, number>();
      return (anchors: readonly string[]) => {
        const key = resultKey(owner, anchors);
        const index = offsets.get(key) ?? 0;
        offsets.set(key, index + 1);
        return entries.get(key)?.rankings[index];
      };
    },
    finish(scope: Scope) {
      const owner = scopeKey(scope);
      for (const [key, entry] of entries) if (entry.scope === owner) entries.delete(key);
    },
    close() {
      entries.clear();
    },
  };
}
