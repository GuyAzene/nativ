import SwiftUI

/// Transit modes for the Filter sheet (Israel's set).
enum RideMode: String, CaseIterable, Identifiable {
    case bus, train, lightRail
    var id: String { rawValue }
    var label: String {
        switch self {
        case .bus: return "Bus"
        case .train: return "Train"
        case .lightRail: return "Light rail"
        }
    }
    var icon: String {
        switch self {
        case .bus: return "bus.fill"
        case .train: return "train.side.front.car"
        case .lightRail: return "tram.fill"
        }
    }
}

private enum DepartKind: Hashable { case now, leaveAt, arriveBy }

/// "Departure: Now" pill that opens the Change-time sheet (Ruter 5520/5522).
struct DeparturePill: View {
    @Binding var time: Date?
    @Binding var arriveBy: Bool
    @State private var show = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "clock")
            Text(label)
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Theme.accent.opacity(0.18), in: .capsule)
        .foregroundStyle(Theme.accent)
        .contentShape(.capsule)
        // simultaneousGesture(TapGesture()), NOT onTapGesture: a plain
        // onTapGesture anywhere in a view tree that contains a segmented Picker
        // breaks the picker's tap (documented SwiftUI bug). This keeps tap-only
        // behavior (a swipe still drags the sheet) without poisoning the toggle.
        .simultaneousGesture(TapGesture().onEnded { show = true })
        .sheet(isPresented: $show) { ChangeTimeSheet(time: $time, arriveBy: $arriveBy) }
    }

    private var label: String {
        guard let t = time else { return "Leave now" }
        let hm = t.formatted(.dateTime.hour().minute())
        return arriveBy ? "Arrive \(hm)" : "Leave \(hm)"
    }
}

/// "Filter" pill → mode-toggle sheet (Ruter 5521). Visual state for now.
struct FilterPill: View {
    @Binding var modes: Set<RideMode>
    @State private var show = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "slider.horizontal.3")
            Text("Filter")
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(Color(.secondarySystemBackground), in: .capsule)
        .foregroundStyle(.primary)
        .contentShape(.capsule)
        // See DeparturePill: onTapGesture would break the segmented Picker in
        // the same view tree; simultaneousGesture(TapGesture()) avoids that.
        .simultaneousGesture(TapGesture().onEnded { show = true })
        .sheet(isPresented: $show) { FilterSheet(modes: $modes) }
    }
}

private struct ChangeTimeSheet: View {
    @Binding var time: Date?
    @Binding var arriveBy: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var kind: DepartKind = .now
    @State private var date = Date()

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                Picker("", selection: $kind) {
                    Text("Leave now").tag(DepartKind.now)
                    Text("Leave at").tag(DepartKind.leaveAt)
                    Text("Arrive by").tag(DepartKind.arriveBy)
                }
                .pickerStyle(.segmented)

                if kind != .now {
                    DatePicker("", selection: $date, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                        .datePickerStyle(.wheel)
                        .labelsHidden()
                }
                Spacer(minLength: 0)
            }
            .padding()
            .navigationTitle("Change time")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { apply(); dismiss() } label: { Image(systemName: "checkmark") }
                }
            }
        }
        .presentationDetents([.medium])
        .onAppear {
            if let t = time { date = t; kind = arriveBy ? .arriveBy : .leaveAt } else { kind = .now }
        }
    }

    private func apply() {
        switch kind {
        case .now: time = nil; arriveBy = false
        case .leaveAt: time = date; arriveBy = false
        case .arriveBy: time = date; arriveBy = true
        }
    }
}

private struct FilterSheet: View {
    @Binding var modes: Set<RideMode>
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(RideMode.allCases) { mode in
                        Toggle(isOn: Binding(
                            get: { modes.contains(mode) },
                            set: { on in if on { modes.insert(mode) } else { modes.remove(mode) } }
                        )) {
                            Label(mode.label, systemImage: mode.icon)
                        }
                    }
                } footer: {
                    Text("Mode filters are coming to routing soon.")
                }
            }
            .navigationTitle("Filter")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Image(systemName: "checkmark") }
                }
            }
        }
        .presentationDetents([.medium])
    }
}
