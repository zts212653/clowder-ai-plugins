/// Home does not reorder under the owner's hand (construction plan item 15): while he presses a row or
/// scrolls, the rows keep the order he sees, and home's new order is taken once he lets go.
public enum HeldOrder {
    /// `rows` (home's newest data) in the order `shown` lists them: rows still there keep their places, rows
    /// new to the list follow in home's order, rows that left are gone. Nothing shown: home's order.
    public static func apply<Row: Identifiable>(_ rows: [Row], shown: [Row.ID]) -> [Row] {
        guard !shown.isEmpty else { return rows }
        let place = Dictionary(shown.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        let kept = rows.filter { place[$0.id] != nil }.sorted { place[$0.id]! < place[$1.id]! }
        return kept + rows.filter { place[$0.id] == nil }
    }
}
