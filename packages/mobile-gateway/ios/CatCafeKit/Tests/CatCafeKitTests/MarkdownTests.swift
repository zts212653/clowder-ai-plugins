import Foundation
import XCTest
@testable import CatCafeKit

final class MarkdownTests: XCTestCase {
    func testBlocks() {
        let text = """
        ## 今天的三件事
        先说结论：**能装**。
        第二行接着第一行。

        - 网关好了
          还在测重连
        - App 在写
            - 嵌套一层
        1. 先配对
        2) 再说话

        > 引用一句
        > 第二句

        ```swift
        let x = 1
        ```
        ---
        """
        XCTAssertEqual(MarkdownBlock.parse(text), [
            .heading(level: 2, text: "今天的三件事"),
            .paragraph("先说结论：**能装**。\n第二行接着第一行。"),
            .listItem(number: nil, depth: 0, text: "网关好了\n还在测重连"),
            .listItem(number: nil, depth: 0, text: "App 在写"),
            .listItem(number: nil, depth: 2, text: "嵌套一层"),
            .listItem(number: 1, depth: 0, text: "先配对"),
            .listItem(number: 2, depth: 0, text: "再说话"),
            .quote("引用一句\n第二句"),
            .code(language: "swift", text: "let x = 1"),
            .rule,
        ])
    }

    func testParagraphAfterBlankLineIsNotPartOfTheList() {
        XCTAssertEqual(MarkdownBlock.parse("- 一\n- 二\n\n有不顺手的直接说。"), [
            .listItem(number: nil, depth: 0, text: "一"),
            .listItem(number: nil, depth: 0, text: "二"),
            .paragraph("有不顺手的直接说。"),
        ])
    }

    func testTrimDanglingInlineWhileStreaming() {
        XCTAssertEqual(MarkdownBlock.trimDanglingInline("A 队，[看 A 队](/thread/thread_de"), "A 队，看 A 队")
        XCTAssertEqual(MarkdownBlock.trimDanglingInline("A 队，[看 A"), "A 队，看 A")
        XCTAssertEqual(MarkdownBlock.trimDanglingInline("**示例推理"), "示例推理")
        XCTAssertEqual(MarkdownBlock.trimDanglingInline("`配对`、`重"), "`配对`、重")
        let done = "[看 A 队](/thread/thread_demo_team_a) **好了**"
        XCTAssertEqual(MarkdownBlock.trimDanglingInline(done), done)
    }

    func testUnclosedFenceWhileStreamingAndNotAHeading() {
        XCTAssertEqual(MarkdownBlock.parse("#话题不是标题\n```\nlet a"), [
            .paragraph("#话题不是标题"),
            .code(language: nil, text: "let a"),
        ])
    }

    func testInAppLinks() {
        XCTAssertEqual(InAppLink(URL(string: "/thread/thread_demo_main?message=msg_demo_0150")!),
                       .conversation(id: "thread_demo_main", messageId: "msg_demo_0150"))
        XCTAssertEqual(InAppLink(URL(string: "/thread/thread_demo_main")!), .conversation(id: "thread_demo_main", messageId: nil))
        XCTAssertEqual(InAppLink(URL(string: "/group/group:demo_inference")!), .group(id: "group:demo_inference"))
        XCTAssertNil(InAppLink(URL(string: "https://example.com/thread/x")!), "web links open in the browser")
        XCTAssertNil(InAppLink(URL(string: "/settings")!))
        XCTAssertNil(InAppLink(URL(string: "/thread/")!))
        XCTAssertEqual(InAppLink(MessageBlock.Link(label: "A", conversationId: nil, messageId: nil, groupId: "group:g")), .group(id: "group:g"))
        XCTAssertNil(InAppLink(MessageBlock.Link(label: "A", conversationId: nil, messageId: nil, groupId: nil)))
    }

    /// One-line previews of a cat's words (the waiting card, a row's 「待你处理」 line): no Markdown marks.
    func testPlainLineTakesOutInlineMarksAndJoinsLines() {
        XCTAssertEqual(MarkdownBlock.plainLine("**要不要让网页只给这台 Mac 自己访问？**"), "要不要让网页只给这台 Mac 自己访问？")
        XCTAssertEqual(MarkdownBlock.plainLine("请拍板 `示例镜像_p` 的启动权重"), "请拍板 示例镜像_p 的启动权重")
        XCTAssertEqual(MarkdownBlock.plainLine("看 [这条](/thread/thread_demo_main) 再说"), "看 这条 再说")
        XCTAssertEqual(MarkdownBlock.plainLine("第一行\n\n  第二行  "), "第一行 第二行")
    }
}
