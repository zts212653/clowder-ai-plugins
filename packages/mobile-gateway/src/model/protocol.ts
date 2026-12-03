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

export type Presentation = 'lead' | 'plain';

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
  /** `lead` exactly when the conversation carries the home label (see home-label.ts), `plain` otherwise. */
  readonly presentation: Presentation;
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

export interface Home {
  readonly v: 1;
  readonly serverTime: number;
  readonly needsYou: readonly NeedsYouItem[];
  readonly talking: readonly TalkingSlot[];
  readonly working: readonly WorkingItem[];
  /** The lead conversation the owner spoke in last; null when there is none. */
  readonly composeTarget: { readonly conversationId: string; readonly label: string } | null;
  /** Active lead conversations (owner spoke within 7 days, or something under it runs). */
  readonly lines: readonly Conversation[];
  /** The other lead conversations, same order. */
  readonly olderLines: readonly Conversation[];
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
  /** Earlier parts of a cat reply (the web's 收进执行记录 split); empty for everything else. */
  readonly earlier: ReadonlyArray<{ readonly text: string }>;
  /** The final text as bubbles for the lead presentation (cat replies); empty for everything else. */
  readonly bubbles: readonly string[];
  /** The folded process card (cat replies with earlier parts or tool calls); null otherwise. */
  readonly process: MessageProcess | null;
}

export interface MessageProcess {
  readonly toolCalls: number;
  readonly durationMs: number | null;
  readonly brief: readonly string[];
}

/** One tool call of a reply (`GET .../messages/:messageId/process`); never carries the call's arguments. */
export interface ProcessStep {
  readonly tool: string;
  readonly summary: string;
  readonly status: 'ok' | 'error' | 'running';
  readonly at: number;
}

export type ProcessView = 'brief' | 'detail';

/** The host composer draft as the phone sees it: its text and revision (attachments and reply target stay on the host). */
export interface ConversationDraft {
  readonly text: string;
  readonly revision: number;
}

export interface ProtocolError {
  readonly code: string;
  readonly message: string;
}
