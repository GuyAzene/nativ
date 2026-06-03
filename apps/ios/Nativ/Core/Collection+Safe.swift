extension Collection {
    /// Bounds-checked subscript; nil instead of trapping out of range.
    subscript(safe index: Index) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
