import type { MessageSearchInput } from '@clowder-ai/plugin-memory-contract/search';

export interface PassageResult {
  docAnchor: string;
  passageId: string;
  content: string;
  speaker?: string | null;
  createdAt?: string | null;
  rank?: number;
}

export interface MessagePassageIndexState {
  current: boolean;
  suppressThreadTitle: boolean;
}

export interface MessagePassageSearchOptions extends Pick<MessageSearchInput, 'dateFrom' | 'dateTo' | 'sort'> {
  excludeSource?: { threadId: string; messageId: string };
}
