import SwiftUI
import NativCore

/// Horizontal sort pills for the results list.
struct SortBar: View {
    @Binding var mode: SortMode
    private let options: [(SortMode, String)] = [
        (.best, "Best"), (.fastest, "Fastest"),
        (.fewestTransfers, "Fewest changes"), (.leastWalking, "Less walking"),
    ]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(options, id: \.0) { opt in
                    let selected = mode == opt.0
                    Button {
                        withAnimation(.snappy) { mode = opt.0 }
                    } label: {
                        Text(opt.1)
                            .font(.subheadline.weight(.medium))
                            .padding(.horizontal, 14).padding(.vertical, 7)
                            .background(selected ? Theme.accent : Color(.secondarySystemBackground), in: .capsule)
                            .foregroundStyle(selected ? .white : .primary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}
