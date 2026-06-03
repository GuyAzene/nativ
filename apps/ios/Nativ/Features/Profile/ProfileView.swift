import SwiftUI

/// User tab. No auth in v1 (Convex/Better Auth deferred), so this is a ready
/// shell: a guest identity card + preference/about stubs. When auth lands, the
/// header card becomes the sign-in / account entry point.
struct ProfileView: View {
    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 14) {
                        Image(systemName: "person.crop.circle.fill")
                            .font(.system(size: 44))
                            .foregroundStyle(.secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Guest").font(.title3.weight(.semibold))
                            Text("Sign in coming soon").font(.subheadline).foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                    .padding(.vertical, 4)
                }

                Section("Preferences") {
                    Label("Appearance", systemImage: "moon.fill")
                    Label("Language", systemImage: "globe")
                    Label("Notifications", systemImage: "bell.badge")
                }

                Section {
                    Label("Saved places", systemImage: "star")
                    Label("Recent trips", systemImage: "clock.arrow.circlepath")
                }

                Section {
                    Label("About Nativ", systemImage: "info.circle")
                } footer: {
                    Text("Nativ — public transport for Israel.")
                }
            }
            .navigationTitle("You")
        }
    }
}

#Preview { ProfileView() }
