/** Wire types of protocol v1 (packages/mobile-gateway/protocol/PROTOCOL.md). */

export interface CatRef {
  readonly id: string;
  readonly name: string;
  readonly model: string | null;
  readonly avatarUrl: string;
}

/** One routable cat for the @ mention picker, in the desktop's catalog order (`GET /v1/cats`). */
export interface MentionCat {
  readonly id: string;
  /** Short name shown on the row (nickname's first segment, else displayName). */
  readonly name: string;
  readonly displayName: string;
  readonly nickname?: string;
  readonly model: string | null;
  readonly defaultModel: string | null;
  /** The `@handle` inserted when picked (from the cat's first mention pattern / unique handle). */
  readonly handle: string;
  readonly mentionPatterns: readonly string[];
  readonly breedId?: string;
  readonly breedDisplayName?: string;
  readonly roleDescription?: string;
  readonly avatarUrl: string;
  readonly isLead: boolean;
}

export type StatusKind = 'idle' | 'thinking' | 'working' | 'replying' | 'replied' | 'error';

export interface ConversationStatus {
  readonly kind: StatusKind;
  /**
   * Present when `text` is one of the gateway's own phrases (see status.ts): a stable key the app can
   * show in its own language. Absent when `text` is the cat's own words.
   */
  readonly key?: string;
  /** The one value a keyed phrase takes: the cat a run is handed to, for `handoff`. */
  readonly arg?: string;
  /** The line in Chinese: the fallback, and what the watch shows. */
  readonly text: string;
  readonly at: number;
  readonly executionId?: string;
  readonly invocationId?: string;
  /** The cat whose activity/run this status describes (follows the actually running cat, not a static fallback). */
  readonly cat?: CatRef | null;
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
  /** `lead` exactly when the conversation carries the 「指挥」 label (see labels.ts), `plain` otherwise. */
  readonly presentation: Presentation;
  /** Carries the 「首页」 label: pinned to home, it never folds. */
  readonly homePinned: boolean;
  /** Carries the 「总」 label: the conversation opened by the bottom 「总」 tab. */
  readonly isGeneral?: boolean;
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

/** Why a star is on home, for small chips; the app skips kinds it does not know. */
export type StarWhy =
  | { readonly kind: 'visits'; readonly days14: number; readonly days60: number }
  | { readonly kind: 'rhythm'; readonly everyDays: number; readonly due: boolean }
  | { readonly kind: 'galaxy'; readonly activeKids14d: number }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'pinned' };

/** A conversation opened from a star: one of the sky's moons. */
export interface StarKid {
  readonly id: string;
  readonly title: string;
  readonly lastActiveAt: number;
  readonly running: boolean;
  readonly waiting: boolean;
}

/** One of the host's ranked stars: the conversation plus where it stands on home. */
export interface Star extends Conversation {
  readonly homeFields?: import('./home-data.js').HomeStarFields;
  readonly name: string;
  readonly rank: number;
  /** Past the first HOME_ROWS and not `homePinned`. */
  readonly folded: boolean;
  readonly note: { readonly text: string; readonly asOf: number } | null;
  readonly waiting: { readonly count: number; readonly oldestAt: number } | null;
  readonly lastActiveAt: number;
  readonly why: readonly StarWhy[];
  readonly kids: readonly StarKid[];
}

/** The cat that asked, with the @ that reaches it on the host now (null when it cannot be reached). */
export interface WaitingCat extends CatRef {
  readonly handle: string | null;
}

/** An @-mention or approval waiting for the owner, in the host's order. */
export interface WaitingItem {
  readonly id: string;
  readonly kind: 'mention' | 'approval';
  readonly conversationId: string;
  readonly conversationName: string;
  readonly cat: WaitingCat | null;
  readonly line: string;
  readonly text: string;
  readonly messageId: string;
  readonly at: number;
  /** How much the conversation moved since the @ (`lastAt` null when nothing came); left out when unknown. */
  readonly after?: { readonly messages: number; readonly lastAt: number | null };
  /** What he is asked to do, one line, shown before `line`; left out until judged and on approvals. */
  readonly ask?: string;
  /** Whether this @ asks anything of him, and who said so; left out until judged and on approvals. */
  readonly judgement?: {
    readonly needsOwner: boolean;
    /** The status cat's reason; may be empty. */
    readonly reason: string;
    /** `owner` once he corrected it. */
    readonly by: 'status-cat' | 'owner';
    readonly at: number;
  };
}

/** An item left waiting for seven days or more: shaped like a waiting item, plus when it reached seven days. */
export interface StaleItem extends WaitingItem {
  readonly staleSince: number;
}

export interface Home {
  readonly v: 1;
  readonly serverTime: number;
  /** This gateway start, one more on every start; versions count within it (a new run starts again at 1). */
  readonly run: number;
  /** One more for every home built and every write answered in this run: the app keeps the highest. */
  readonly version: number;
  /** The host's ranking, best first. */
  readonly stars: readonly Star[];
  /** When the host computed the stars; null while the gateway has none. */
  readonly starsAsOf: number | null;
  readonly waiting: readonly WaitingItem[];
  /** In the host's order; not repeated in `waiting`. */
  readonly stale: readonly StaleItem[];
  /** The @s that ask nothing of him (`judgement.needsOwner` false), oldest first; in neither list above. */
  readonly quiet: readonly WaitingItem[];
  /** How many conversations the full list has (the host's count). */
  readonly allCount: number;
  /** The star the owner spoke in last (its `name`; the app words the button in its own language); null when there is none. */
  readonly composeTarget: { readonly conversationId: string; readonly name: string } | null;
  /** The conversation carrying the 「总」 label (newest active when more than one); null when none is tagged. */
  readonly generalConversationId: string | null;
  /** Summary of the 「总」 conversation when tagged; null otherwise. */
  readonly generalConversation: Conversation | null;
  readonly talking: readonly TalkingSlot[];
  readonly working: readonly WorkingItem[];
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

export type WorkMediaKind = 'html' | 'image' | 'video';

export interface WorkBlock {
  readonly kind: 'work';
  readonly contentRef: string;
  readonly ownerRevision: number;
  readonly title: string;
  readonly mediaKind: WorkMediaKind;
  readonly mime?: string;
  /** Optional gateway-relative cover image path (`/v1/media?u=…`). */
  readonly coverSrc?: string;
}

export type CardResolutionStatus = 'approved' | 'rejected' | 'withdrawn' | 'expired' | 'superseded' | 'unknown';

/** Final decision state of a proposal card, hydrated from the host's live proposal record. */
export interface CardResolution {
  readonly status: CardResolutionStatus;
  readonly threadId?: string;
  readonly threadTitle?: string;
  readonly reason?: string;
  readonly decidedAt?: number;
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
      readonly resolution?: CardResolution;
    }
  | WorkBlock
  | { readonly kind: 'images'; readonly title?: string; readonly items: readonly ImageItem[] }
  | { readonly kind: 'files'; readonly items: readonly FileItem[] }
  | { readonly kind: 'unsupported'; readonly title: string };

export type WorksFilter = 'recent' | 'placed' | 'html' | 'image' | 'video';

export interface WorkSummary {
  readonly contentRef: string;
  readonly ownerRevision: number;
  readonly currentOwnerRevision: number;
  readonly title: string;
  readonly kind: WorkMediaKind;
  readonly mime?: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly cat: CatRef | null;
  readonly updatedAt: number;
  readonly coverSrc?: string;
  readonly sourceMessageId?: string;
}

export interface WorkDetail {
  readonly contentRef: string;
  readonly title: string;
  readonly kind: WorkMediaKind;
  readonly mime: string;
  readonly ownerRevision: number;
  readonly currentOwnerRevision: number;
  readonly revisions: readonly number[];
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly cat: CatRef | null;
  readonly coverSrc?: string;
  readonly contentUrl: string;
  readonly updatedAt: number | null;
}

export interface WorkAnnotation {
  readonly id: string;
  readonly index: number;
  readonly body: string;
  readonly quote: string;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly ownerRevision: number;
  readonly authorName: string;
  readonly authorKind: 'human' | 'cat';
  readonly createdAt: number;
  readonly resolved: boolean;
}

export type TaskStatusKind = 'todo' | 'doing' | 'awaiting_review' | 'done' | 'cancelled';

export interface TaskStep {
  readonly title: string;
  readonly status: 'done' | 'doing' | 'todo';
  readonly note?: string;
  readonly at?: number;
}

export interface TaskSummary {
  readonly id: string;
  readonly title: string;
  readonly plan: string;
  readonly status: TaskStatusKind;
  readonly statusLabel: string;
  readonly updatedAt: number;
  readonly threadId: string;
  readonly targetThreadId: string;
  readonly targetThreadTitle: string;
  readonly ownerCat: CatRef | null;
  readonly isEntrusted: boolean;
}

export type TaskStopActionKind = 'cancel_entrusted' | 'cancel_wait';

export type TaskExecutionStopState =
  | 'not_requested'
  | 'not_running'
  | 'prevented_start'
  | 'stopped'
  | 'not_stopped'
  | 'unknown';

export interface TaskStopOutcome {
  readonly kind: 'entrusted_cancelled' | 'wait_cancelled';
  readonly executionStopState?: TaskExecutionStopState;
  readonly executionStopReasonCode?: string;
}

export interface TaskDetail extends TaskSummary {
  readonly steps: readonly TaskStep[];
  readonly works: readonly WorkSummary[];
  /** Works on the execution thread that are not explicitly attributed to this task. */
  readonly threadWorks?: readonly WorkSummary[];
  readonly blocker?: string;
  readonly nextStep?: string;
  readonly canAccept: boolean;
  readonly canStop: boolean;
  readonly stopAction?: TaskStopActionKind;
  readonly entrustedRevision?: number;
}

/** One file attached to a message (`contentBlocks` file upload). */
export interface FileItem {
  readonly name: string;
  readonly mimeType?: string;
  readonly size?: number;
}

/** One picture of an `images` block; `src` is the gateway's own path (`/v1/media?u=…`). */
export interface ImageItem {
  readonly src: string;
  readonly alt?: string;
  readonly caption?: string;
}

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
  readonly briefTools?: readonly { readonly tool: string; readonly toolCopyKey?: string; readonly count: number }[];
}

/** One tool call of a reply (`GET .../messages/:messageId/process`); never carries the call's arguments. */
export interface ProcessStep {
  readonly tool: string;
  readonly toolCopyKey?: string;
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
