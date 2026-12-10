export const DeferredPersonMemoryReceiptKeys = {
  receipt: (ownerUserId: string, receiptId: string) =>
    'person-memory:deferred-receipt:' + encodeURIComponent(ownerUserId) + ':' + encodeURIComponent(receiptId),
  owner: (receiptId: string) => 'person-memory:deferred-receipt-owner:' + encodeURIComponent(receiptId),
  ready: (ownerUserId: string) => 'person-memory:deferred-ready:' + encodeURIComponent(ownerUserId),
  proposal: (ownerUserId: string, proposalId: string) =>
    'person-memory:deferred-proposal:' + encodeURIComponent(ownerUserId) + ':' + encodeURIComponent(proposalId),
  dedupe: (ownerUserId: string, dedupeHash: string) =>
    `person-memory:deferred-dedupe:${encodeURIComponent(ownerUserId)}:${dedupeHash}`,
} as const;
