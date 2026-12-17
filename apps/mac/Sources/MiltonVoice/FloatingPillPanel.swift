import AppKit
import MiltonVoiceCore
import SwiftUI

/// The recording pill: a dark frosted, non-activating 268 x 42 panel that floats over every
/// Space, never takes focus from the call, and remembers where it was dragged.
@MainActor
final class FloatingPillController {
    static let size = NSSize(width: 268, height: 42)
    private let panel: NSPanel
    private var moveObserver: NSObjectProtocol?

    init(model: AppModel) {
        panel = NSPanel(contentRect: NSRect(origin: .zero, size: Self.size),
                        styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
                        backing: .buffered, defer: true)
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovableByWindowBackground = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.setFrameAutosaveName("MiltonVoicePill")

        let effect = NSVisualEffectView(frame: NSRect(origin: .zero, size: Self.size))
        effect.material = .hudWindow
        effect.appearance = NSAppearance(named: .vibrantDark)
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = Self.size.height / 2
        effect.layer?.masksToBounds = true
        let host = NSHostingView(rootView: PillView(model: model))
        host.frame = effect.bounds
        host.autoresizingMask = [.width, .height]
        effect.addSubview(host)
        panel.contentView = effect

        if !panel.setFrameUsingName("MiltonVoicePill"), let screen = NSScreen.main {
            let f = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(x: f.midX - Self.size.width / 2, y: f.maxY - Self.size.height - 12))
        }
    }

    /// Shown without activating the app or taking key focus from the call.
    func show() { panel.orderFrontRegardless() }
    func hide() { panel.orderOut(nil) }
}

/// Stamp-red pulsing light, elapsed time, the two level meters, the capture mode, Stop, and
/// during the silence warning a countdown bar with "Keep recording". Drawn only while a
/// recording runs (the panel is shown exactly then): a hidden pill keeps no timeline or
/// repeating animation going.
struct PillView: View {
    let model: AppModel

    var body: some View {
        if model.isRecording, let start = model.recordingStartedAt {
            RecordingPill(model: model, start: start)
        }
    }
}

private struct RecordingPill: View {
    let model: AppModel
    let start: Date
    @State private var pulse = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Circle().fill(Theme.stampRed).frame(width: 9, height: 9)
                    .opacity(pulse ? 0.35 : 1)
                    .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: pulse)
                    .onAppear { pulse = true }
                    .accessibilityLabel("Recording")
                // Anchored to the recording's start, so a redraw of the pill neither replaces the
                // schedule nor shifts its ticks off whole seconds.
                TimelineView(.periodic(from: start, by: 1)) { ctx in
                    Text(clock(ctx.date.timeIntervalSince(start)))
                        .font(Theme.mono(12, weight: .medium)).foregroundStyle(.white).monospacedDigit()
                }
                PillMeters(model: model)
                Text(model.captureMode == .dualTrack ? "DUAL" : "MIC")
                    .font(Theme.mono(9, weight: .semibold)).foregroundStyle(.white.opacity(0.75))
                    .padding(.horizontal, 4).overlay(RoundedRectangle(cornerRadius: 3).stroke(.white.opacity(0.4)))
                Spacer(minLength: 0)
                if model.silenceCountdown != nil {
                    Button("Keep") { model.keepRecording() }
                        .buttonStyle(.plain).font(Theme.mono(10, weight: .semibold)).foregroundStyle(.white)
                        .help("Keep recording")
                }
                Button { model.stop(reason: .userStop) } label: {
                    RoundedRectangle(cornerRadius: 2).fill(.white).frame(width: 10, height: 10)
                        .padding(6).background(Circle().fill(Theme.stampRed))
                }
                .buttonStyle(.plain).help("Stop recording").accessibilityLabel("Stop recording")
            }
            .padding(.horizontal, 12).frame(height: model.silenceCountdown == nil ? 42 : 38)
            if let remaining = model.silenceCountdown {
                GeometryReader { g in
                    Rectangle().fill(Theme.stampRed).frame(width: g.size.width * max(0, min(1, remaining / 60)))
                }
                .frame(height: 4)
                .accessibilityLabel("Silence: stopping in \(Int(remaining)) seconds")
            }
        }
    }
}

/// The level meters: the only part of the pill that reads `levels`, which changes many
/// times a second, so only they redraw with it.
private struct PillMeters: View {
    let model: AppModel

    var body: some View {
        LevelMeter(db: model.levels.micDB, label: "Mic")
        if model.captureMode == .dualTrack { LevelMeter(db: model.levels.systemDB, label: "System") }
    }
}

struct LevelMeter: View {
    var db: Double
    var label: String
    var body: some View {
        let level = max(0, min(1, (db + 60) / 60))
        ZStack(alignment: .leading) {
            Capsule().fill(.white.opacity(0.18))
            Capsule().fill(.white.opacity(0.85)).frame(width: 34 * level)
        }
        .frame(width: 34, height: 4)
        .accessibilityLabel("\(label) level")
        .accessibilityValue("\(Int(db)) dB")
    }
}
