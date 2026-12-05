import CatCafeKit
import Foundation

extension ConversationStatus {
    /// The line under a conversation in the app's language: the gateway's own phrases by their key
    /// (the same words it sends in Chinese), a cat's own words as written, and anything this build
    /// does not know as the gateway sent it.
    var displayText: String {
        switch key {
        case "idle": String(localized: "安静")
        case "thinking": String(localized: "在想…")
        case "working": String(localized: "在干活")
        case "replying": String(localized: "在回你")
        case "replied": String(localized: "刚回")
        case "error": String(localized: "出错了")
        case "tool.memory": String(localized: "在搜记忆")
        case "tool.readFile": String(localized: "在读文件")
        case "tool.searchCode": String(localized: "在搜代码")
        case "tool.editCode": String(localized: "在改代码")
        case "tool.runCommand": String(localized: "在跑命令")
        case "tool.web": String(localized: "在查网页")
        case "tool.delegate": String(localized: "在派活")
        case "tool.message": String(localized: "在发消息")
        case "tool.plan": String(localized: "在列计划")
        case "tool.waitExternal": String(localized: "在等外部")
        case "tool.image": String(localized: "在画图")
        case "handoff": arg.map { String(localized: "在交给\($0)") } ?? text
        default: text
        }
    }
}
