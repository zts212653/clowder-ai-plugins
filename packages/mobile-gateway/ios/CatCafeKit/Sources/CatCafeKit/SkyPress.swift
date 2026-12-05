import Foundation

/// What one touch in the sky means once the finger lifts: close it (pushed up far enough, mostly
/// upward), a tap (it never moved and was not a hold), or nothing. A push-up wins over everything
/// that happened earlier in the same touch, including a hold on a star.
public enum SkyPress: Equatable, Sendable {
    case close, tap, none

    public static let pushUp = 90.0

    public static func outcome(dx: Double, dy: Double, moved: Bool, held: Bool) -> SkyPress {
        if -dy > pushUp, abs(dy) > abs(dx) { return .close }
        if held || moved { return .none }
        return .tap
    }
}
