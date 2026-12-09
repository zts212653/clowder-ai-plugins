export interface ScheduledMemberDeliveryGrant {
  readonly grantId: string;
  readonly targetCatId: string;
  readonly threadId: string;
}

export interface ScheduledMemberCandidate {
  readonly catId: string;
  readonly roles: readonly string[];
  readonly lead: boolean;
  readonly scarce: boolean;
}

export interface PluginManagedThreadsHost {
  /** Candidate facts scoped to the current declared delivery occurrence and registered channel. */
  listScheduledMemberCandidates?(input: { readonly channel: string }): Promise<readonly ScheduledMemberCandidate[]>;
  prepareScheduledMemberDelivery?(input: {
    readonly channel: string;
    readonly targetCatId?: string;
  }): Promise<ScheduledMemberDeliveryGrant | null>;
  deliverScheduledMember?(input: {
    readonly grantId: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly messageId: string }>;

  get(input: { readonly channel: string }): Promise<string>;
  ensure(input: { readonly channel: string }): Promise<string>;
  publishScheduledNotice(input: {
    readonly channel: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<string>;
}
