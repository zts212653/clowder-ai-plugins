/** Wire types of protocol v1 (packages/mobile-gateway/protocol/PROTOCOL.md). */

export interface CatRef {
  readonly id: string;
  readonly name: string;
  readonly model: string | null;
  readonly avatarUrl: string;
}

export type StatusKind = 'idle' | 'thinking' | 'working' | 'replying' | 'replied' | 'error';

export interface ConversationStatus {
  readonly kind: StatusKind;
  readonly text: string;
  readonly at: number;
  readonly executionId?: string;
  readonly invocationId?: string;
}

export interface Conversation {
  readonly id: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly cat: CatRef | null;
  readonly status: ConversationStatus;
  readonly running: number;
  readonly needsYou: number;
  readonly unread: number;
  readonly lastHumanAt: number | null;
}

export type ConversationSlot = { readonly kind: 'conversation' } & Conversation;

export interface GroupSlot {
  readonly kind: 'group';
  readonly id: string;
  readonly name: string;
  readonly conversationCount: number;
  readonly latest: Conversation;
  readonly running: number;
  readonly needsYou: number;
  readonly unread: number;
  readonly lastHumanAt: number | null;
  readonly pinned: boolean;
}

export type TalkingSlot = ConversationSlot | GroupSlot;

export interface WorkingItem {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly cat: CatRef | null;
  readonly startedAt: number;
}

export interface Choice {
  readonly id: string;
  readonly label: string;
}

export interface NeedsYouItem {
  readonly id: string;
  readonly kind: 'mention' | 'decision' | 'error';
  readonly conversationId: string;
  readonly conversationTitle: string;
  readonly cat: CatRef | null;
  readonly summary: string;
  readonly messageId: string;
  readonly at: number;
  readonly choices: readonly Choice[] | null;
}

export interface FrontDesk {
  readonly conversationId: string;
  readonly displayName: string;
  readonly dutyCat: CatRef | null;
}

export interface Home {
  readonly v: 1;
  readonly serverTime: number;
  /** Where the app opens; null when the household front desk has never been opened on this Mac. */
  readonly frontDesk: FrontDesk | null;
  readonly needsYou: readonly NeedsYouItem[];
  readonly talking: readonly TalkingSlot[];
  readonly working: readonly WorkingItem[];
  readonly composeTarget: { readonly conversationId: string; readonly label: string } | null;
}

export type MessageAuthor =
  | { readonly kind: 'user' }
  | { readonly kind: 'cat'; readonly catId: string; readonly name: string; readonly model?: string }
  | { readonly kind: 'other'; readonly name?: string };

export interface CardLink {
  readonly label: string;
  readonly conversationId?: string;
  readonly messageId?: string;
  readonly groupId?: string;
}

export type MessageBlock =
  | {
      readonly kind: 'card';
      readonly title: string;
      readonly body: string;
      readonly tone?: string;
      readonly fields?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
      readonly links?: readonly CardLink[];
      readonly actions?: ReadonlyArray<{ readonly label: string }>;
    }
  | { readonly kind: 'unsupported'; readonly title: string };

export interface Message {
  readonly id: string;
  readonly clientId: string | null;
  readonly conversationId: string;
  readonly author: MessageAuthor;
  readonly text: string;
  readonly at: number;
  readonly quote: { readonly text: string; readonly sourceMessageId: string } | null;
  readonly blocks: readonly MessageBlock[];
}

export interface ProtocolError {
  readonly code: string;
  readonly message: string;
}
