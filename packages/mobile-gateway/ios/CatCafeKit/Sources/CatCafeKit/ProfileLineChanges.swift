import Foundation

/// Line changes on the two complete fields from the profile card. A final newline is a real change.
public struct ProfileLineChanges: Sendable {
    public enum Line: Equatable, Sendable {
        case removed(Int, String)
        case added(Int, String)
        case context(Int, String)
        case omitted(Int)
    }

    public let initial: Bool
    public let added: Int
    public let removed: Int
    public let lines: [Line]

    public init(before: String, after: String) {
        // The producer renders this placeholder in the full text on first write.
        let old = Self.physicalLines(before == "（空 — 首次写入）" ? "" : before)
        let new = Self.physicalLines(after)
        initial = old.isEmpty && !new.isEmpty
        let changes = new.difference(from: old) { $0.utf8.elementsEqual($1.utf8) }
        var deletions = Set<Int>()
        var additions = Set<Int>()
        for change in changes {
            switch change {
            case .remove(let offset, _, _): deletions.insert(offset)
            case .insert(let offset, _, _): additions.insert(offset)
            }
        }
        added = additions.count
        removed = deletions.count
        var rows: [Line] = []
        var i = 0, j = 0
        while i < old.count || j < new.count {
            if deletions.contains(i) {
                rows.append(.removed(i + 1, old[i]))
                i += 1
            } else if additions.contains(j) {
                rows.append(.added(j + 1, new[j]))
                j += 1
            } else {
                let start = j
                while i < old.count && j < new.count && !deletions.contains(i) && !additions.contains(j) {
                    i += 1
                    j += 1
                }
                let hasNext = i < old.count || j < new.count
                let hasPrevious = !rows.isEmpty
                if hasPrevious { rows.append(.context(start + 1, new[start])) }
                if hasNext {
                    if hasPrevious && j - start > 2 { rows.append(.omitted(j - start - 2)) }
                    if j - start > 1 || !hasPrevious { rows.append(.context(j, new[j - 1])) }
                }
            }
        }
        lines = rows
    }

    private static func physicalLines(_ text: String) -> [String] {
        let pieces = text.components(separatedBy: "\n")
        return pieces.enumerated().compactMap { index, line in
            if index < pieces.count - 1 { return line + "\n" }
            return line.isEmpty ? nil : line
        }
    }
}
