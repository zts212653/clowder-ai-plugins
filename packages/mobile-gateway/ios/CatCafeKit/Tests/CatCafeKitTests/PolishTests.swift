import CatCafeKit
import Foundation
import Testing

@Suite("Phone v6 polish helpers and protocol decoding")
struct PolishTests {
    private let opus = CatRef(id: "opus55", name: "宪宪", model: "Opus 5.5", avatarUrl: "/v1/avatars/opus55")
    private let astra = CatRef(id: "codex63-astra", name: "小星星", model: "GPT-6.3 Astra", avatarUrl: "/v1/avatars/codex63-astra")
    private let neon = CatRef(id: "gemini-neon", name: "奶盖", model: "Gemini 4 Neon", avatarUrl: "/v1/avatars/gemini-neon")

    private var catalog: [MentionCat] {
        [
            MentionCat(id: "opus55", name: "宪宪", handle: "@opus55", handles: ["@opus55", "@宪宪"], model: "Opus 5.5", avatarUrl: "/v1/avatars/opus55", isLead: true),
            MentionCat(id: "codex63-astra", name: "小星星", handle: "@codex63-astra", handles: ["@codex63-astra", "@小星星"], model: "GPT-6.3 Astra", avatarUrl: "/v1/avatars/codex63-astra"),
            MentionCat(id: "gemini-neon", name: "奶盖", handle: "@gemini-neon", handles: ["@gemini-neon", "@奶盖"], model: "Gemini 4 Neon", avatarUrl: "/v1/avatars/gemini-neon"),
        ]
    }

    @Test("CardFieldPresentation stacks multiline, long, or Markdown fields and keeps compact metadata inline")
    func cardFieldPresentation() {
        // Multiline Markdown proposal first-message field (exact failure mode from real proposal cards).
        let proposalFirstMessage = """
        @gemini-neon
        **分 PR**：
        - PR1：修决定态卡片与 Markdown 排版
        - PR2：改名子对话并同步顶栏选猫

        **验收**：
        1. **Working**：卡片不留右缩进
        2. 跑通 `swift test` 与模拟器截图
        """
        #expect(CardFieldPresentation.isBlock(proposalFirstMessage))
        #expect(CardFieldPresentation.isBlock("这行只有单行但带着 **粗体** 和 `code`"))
        #expect(CardFieldPresentation.isBlock("[查看目标](/thread/thread_demo_child)"))
        #expect(CardFieldPresentation.isBlock("1. 第一项"))
        #expect(CardFieldPresentation.isBlock(String(repeating: "字", count: 49)))

        // Compact metadata stays horizontal.
        #expect(!CardFieldPresentation.isBlock("奶盖"))
        #expect(!CardFieldPresentation.isBlock("子任务"))
        #expect(!CardFieldPresentation.isBlock("只回最终结果"))
        #expect(!CardFieldPresentation.isBlock("18.8 ms"))
    }

    @Test("MessageBlock.Card.Resolution decodes all terminal states and tolerates unknown statuses")
    func cardResolutionDecode() throws {
        let json = """
        {
          "kind": "card",
          "title": "示例提议",
          "body": "摘要",
          "fields": [{"label": "首条消息", "value": "**分 PR**"}],
          "resolution": {
            "status": "approved",
            "threadId": "thread_demo_opened",
            "threadTitle": "示例子对话",
            "decidedAt": 1797637000000
          }
        }
        """
        let block = try JSONDecoder().decode(MessageBlock.self, from: Data(json.utf8))
        guard case .card(let card) = block else {
            Issue.record("expected card block")
            return
        }
        #expect(card.actions == nil)
        #expect(card.resolution?.status == .approved)
        #expect(card.resolution?.threadId == "thread_demo_opened")
        #expect(card.resolution?.threadTitle == "示例子对话")

        let rejectedJSON = """
        {"kind":"card","title":"示例驳回","resolution":{"status":"rejected","reason":"合并处理"}}
        """
        let rejected = try JSONDecoder().decode(MessageBlock.self, from: Data(rejectedJSON.utf8))
        guard case .card(let rCard) = rejected else {
            Issue.record("expected card block")
            return
        }
        #expect(rCard.resolution?.status == .rejected)
        #expect(rCard.resolution?.reason == "合并处理")

        let unknownJSON = """
        {"kind":"card","title":"未知状态","resolution":{"status":"future_state"}}
        """
        let unknown = try JSONDecoder().decode(MessageBlock.self, from: Data(unknownJSON.utf8))
        guard case .card(let uCard) = unknown else {
            Issue.record("expected card block")
            return
        }
        #expect(uCard.resolution?.status == .unknown("future_state"))
    }

    @Test("ConversationHeaderCat and Conversation.displayCat follow the actively running cat")
    func headerCatFollowsActiveRunner() {
        let runningAstra = ConversationStatus(kind: .thinking, text: "在想…", key: "thinking", cat: astra)
        let conv = Conversation(id: "thread_demo", title: "示例线", cat: opus, status: runningAstra)
        #expect(conv.displayCat == astra)
        #expect(ConversationHeaderCat.resolve(conversation: conv, optimisticCat: nil, hasCatReplies: true) == astra)

        let replied = ConversationStatus(kind: .replied, text: "刚回", key: "replied")
        let idleConv = Conversation(id: "thread_demo", title: "示例线", cat: opus, status: replied)
        #expect(idleConv.displayCat == opus)
        #expect(ConversationHeaderCat.resolve(conversation: idleConv, optimisticCat: nil, hasCatReplies: true) == opus)

        // Brand-new thread with optimistic first-message @cat before any status or reply arrives.
        let freshConv = Conversation(id: "thread_new", title: "新对话", cat: nil, status: ConversationStatus(kind: .idle, text: "安静", key: "idle"))
        #expect(ConversationHeaderCat.resolve(conversation: freshConv, optimisticCat: astra, hasCatReplies: false) == astra)
        // Once a real cat reply arrives, optimistic override yields to conversation.cat.
        let settledConv = Conversation(id: "thread_new", title: "新对话", cat: astra, status: replied)
        #expect(ConversationHeaderCat.resolve(conversation: settledConv, optimisticCat: opus, hasCatReplies: true) == astra)
    }

    @Test("ConversationDetail decodes host defaultRecipients when present and nil when omitted")
    func conversationDetailDefaultRecipients() throws {
        let withRecipients = """
        {
          "conversation": {
            "id": "thread_demo",
            "title": "示例",
            "cat": {"id": "opus55", "name": "宪宪", "model": "Opus 5.5"},
            "status": {"kind": "replied", "text": "刚回", "key": "replied"}
          },
          "children": {"total": 2, "running": 1},
          "hasMore": false,
          "messages": [],
          "defaultRecipients": [
            {"id": "codex63-astra", "name": "小星星", "model": "GPT-6.3 Astra", "avatarUrl": "/v1/avatars/codex63-astra"}
          ]
        }
        """
        let decoded = try JSONDecoder().decode(ConversationDetail.self, from: Data(withRecipients.utf8))
        #expect(decoded.defaultRecipients?.map(\.id) == ["codex63-astra"])
        #expect(ConversationPlaceholder.joinedNames(from: decoded.defaultRecipients ?? [], separator: "、") == "小星星")
        #expect(ConversationPlaceholder.joinedNames(from: [astra, neon], separator: ", ") == "小星星, 奶盖")
        #expect(ConversationPlaceholder.joinedNames(from: [], separator: "、") == nil)

        let withoutRecipients = """
        {
          "conversation": {
            "id": "thread_demo",
            "title": "示例",
            "cat": null,
            "status": {"kind": "idle", "text": "安静"}
          },
          "children": {"total": 0, "running": 0},
          "hasMore": false,
          "messages": []
        }
        """
        let older = try JSONDecoder().decode(ConversationDetail.self, from: Data(withoutRecipients.utf8))
        #expect(older.defaultRecipients == nil)
    }

    @Test("MentionPicker.leadingMentionedCat and NewConversationSubmission avoid default-cat flash on @cat first messages")
    func newConversationExplicitMentionPlan() {
        #expect(MentionPicker.leadingMentionedCat(in: "@codex63-astra 嘿嘿来聊聊", cats: catalog)?.id == "codex63-astra")
        #expect(MentionPicker.leadingMentionedCat(in: "@小星星：帮我看看", cats: catalog)?.id == "codex63-astra")
        #expect(MentionPicker.leadingMentionedCat(in: "普通消息 @codex63-astra", cats: catalog) == nil)
        #expect(MentionPicker.leadingMentionedCat(in: "纯文字消息", cats: catalog) == nil)

        // Ready host routing preview with explicit @mention -> preferredCats=[] + immediate astra header/placeholder.
        let byMentionPreview = RoutingPreview(
            targets: [.init(catId: "codex63-astra", name: "小星星")],
            reason: "current_message_mentions"
        )
        let mentionPlan = NewConversationSubmission.resolve(
            text: "@codex63-astra 嘿嘿来聊聊",
            routing: byMentionPreview,
            routingMatchesInput: true,
            defaultPreferredCats: ["opus55"],
            mentionCats: catalog
        )
        #expect(mentionPlan.preferredCats == [])
        #expect(mentionPlan.optimisticCat?.id == "codex63-astra")
        #expect(mentionPlan.defaultRecipients.map(\.id) == ["codex63-astra"])

        // Fallback when routing preview is unavailable but first token explicitly @mentions a cat.
        let fallbackPlan = NewConversationSubmission.resolve(
            text: "@codex63-astra 嘿嘿来聊聊",
            routing: nil,
            routingMatchesInput: false,
            defaultPreferredCats: ["opus55"],
            mentionCats: catalog
        )
        #expect(fallbackPlan.preferredCats == [])
        #expect(fallbackPlan.optimisticCat?.id == "codex63-astra")

        // Plain message without @ preserves 「总」 cat defaultPreferredCats.
        let plainPreview = RoutingPreview(
            targets: [.init(catId: "opus55", name: "宪宪")],
            reason: "preferred_cat"
        )
        let plainPlan = NewConversationSubmission.resolve(
            text: "今天有什么安排",
            routing: plainPreview,
            routingMatchesInput: true,
            defaultPreferredCats: ["opus55"],
            mentionCats: catalog
        )
        #expect(plainPlan.preferredCats == ["opus55"])
        #expect(plainPlan.optimisticCat?.id == "opus55")
    }
}
