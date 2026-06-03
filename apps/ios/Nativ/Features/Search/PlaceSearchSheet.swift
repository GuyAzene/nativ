import SwiftUI
import MapKit
import NativCore

/// Dedicated search window for one endpoint (Ruter's "Starting point" /
/// "Destination" sub-sheet). Opens over the map when a From/To row is tapped:
/// a focused search field, "From current location", and Apple Maps suggestions.
/// Picking resolves the place and closes (or advances to the other field).
struct PlaceSearchSheet: View {
    let vm: SearchViewModel
    @Binding var isPresented: Bool
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                searchField
                if vm.myLoc != nil { currentLocationCard }
                suggestionList
                Spacer(minLength: 0)
            }
            .padding()
            .navigationTitle(vm.activeField == .from ? "Starting point" : "Destination")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { isPresented = false } label: { Image(systemName: "xmark") }
                }
            }
        }
        .presentationDetents([.large])
        // Focus after the sheet finishes presenting so the keyboard comes up
        // promptly and reliably (setting it during .onAppear can stall).
        .task {
            vm.setQuery(vm.activeText)
            try? await Task.sleep(for: .milliseconds(60))
            focused = true
        }
        .onChange(of: vm.activeText) { _, t in vm.setQuery(t) }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Search", text: Binding(
                get: { vm.activeText },
                set: { vm.onChangeText(vm.activeField, $0) }
            ))
            .focused($focused)
            .autocorrectionDisabled()
            .submitLabel(.search)
            if !vm.activeText.isEmpty {
                Button { vm.clear(vm.activeField) } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 12))
    }

    private var currentLocationCard: some View {
        Button { vm.onUseMyLocation(); afterPick() } label: {
            HStack(spacing: 12) {
                Image(systemName: "location.fill")
                    .font(.title3).foregroundStyle(Theme.accent)
                    .frame(width: 40, height: 40)
                    .background(Theme.accent.opacity(0.15), in: .circle)
                VStack(alignment: .leading, spacing: 1) {
                    Text("From current location").fontWeight(.medium)
                    Text("Use your current position").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Image(systemName: "location.north.fill").foregroundStyle(Theme.accent)
            }
            .padding(12)
            .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 12))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    private var suggestionList: some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                if vm.searching && vm.completions.isEmpty {
                    ProgressView().frame(maxWidth: .infinity).padding()
                } else if vm.hasSearched && vm.completions.isEmpty && !vm.activeText.isEmpty {
                    Text("No matches").foregroundStyle(.secondary).padding()
                }
                ForEach(Array(vm.completions.enumerated()), id: \.offset) { _, c in
                    Button { vm.onPick(c); afterPick() } label: { SuggestionRow(completion: c) }
                        .buttonStyle(.plain)
                    Divider()
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
    }

    /// After a pick: always close this window. No auto-advance to the other
    /// field — From and To are separate, deliberate selections.
    private func afterPick() {
        vm.requestFocus = nil
        isPresented = false
    }
}
