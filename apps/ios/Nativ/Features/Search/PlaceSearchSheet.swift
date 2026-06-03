import SwiftUI
import MapKit
import NativCore

/// Dedicated search window for one endpoint (Ruter's "Starting point" /
/// "Destination"). Focused field, "From current location", Apple Maps
/// suggestions. Picking resolves the place and closes (no auto-advance).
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
        .task {
            try? await Task.sleep(for: .milliseconds(60))
            focused = true
        }
        .onChange(of: vm.query) { _, t in vm.setQuery(t) }
        .onChange(of: vm.navigate) { _, n in if n != nil { isPresented = false } }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Search", text: Binding(get: { vm.query }, set: { vm.setQuery($0) }))
                .focused($focused)
                .autocorrectionDisabled()
                .submitLabel(.search)
            if !vm.query.isEmpty {
                Button { vm.clearActive() } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 12))
    }

    private var currentLocationCard: some View {
        Button { vm.useMyLocation(); isPresented = false } label: {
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
                } else if vm.hasSearched && vm.completions.isEmpty && !vm.query.isEmpty {
                    Text("No matches").foregroundStyle(.secondary).padding()
                }
                ForEach(Array(vm.completions.enumerated()), id: \.offset) { _, c in
                    Button { vm.onPick(c) } label: { SuggestionRow(completion: c) }
                        .buttonStyle(.plain)
                    Divider()
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
    }
}
