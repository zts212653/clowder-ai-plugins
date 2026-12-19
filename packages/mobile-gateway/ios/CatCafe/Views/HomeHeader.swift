import SwiftUI

struct HomeHeader: View {
    @Environment(AppModel.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            HeaderCircleButton(systemName: "line.3.horizontal", accessibilityLabel: "打开抽屉", identifier: "drawerButton") {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                    app.drawerOpen = true
                }
            }
            Text("Cat Café")
                .font(Fonts.brand)
                .foregroundStyle(Palette.ink)
            Spacer()
            Button {
                app.showTodo = true
            } label: {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: "tray")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Palette.ink)
                        .frame(width: 34, height: 34)
                        .background(Palette.surface2, in: Circle())
                        .overlay(Circle().strokeBorder(Palette.hairline, lineWidth: 1))
                    if let count = app.todo.badgeCount, count > 0 {
                        Text(count > 99 ? "99+" : "\(count)")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(Color.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1.5)
                            .background(Palette.primary, in: Capsule())
                            .offset(x: 6, y: -4)
                    } else if app.todo.badgeHasUnknownItems {
                        Circle()
                            .fill(Palette.waitingDot)
                            .frame(width: 8, height: 8)
                            .offset(x: 2, y: -1)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(app.todo.t("mailboxV2Copy.title"))
            .accessibilityIdentifier("openTodoButton")

            HeaderCircleButton(systemName: "square.and.pencil", accessibilityLabel: "新对话", identifier: "newConversationButton") {
                app.openNewConversation()
            }
        }
        .padding(.top, 6)
        .padding(.bottom, 4)
        .padding(.horizontal, 18)
    }
}
