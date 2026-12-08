export const DeferredPersonMemoryReceiptKeys = {
  dedupe: (ownerUserId: string, dedupeHash: string) =>
    `person-memory:deferred-dedupe:${encodeURIComponent(ownerUserId)}:${dedupeHash}`,
} as const;
