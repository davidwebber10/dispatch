import SwiftUI
import UIKit
import DispatchKit

/// Screen 7: a call to Chat. The close button goes back to Chat while the call goes on; a tap on the orb
/// stops the voice in the middle of a sentence (the web's bar does the same); mute, end and the speaker.
struct VoiceScreen: View {
    let voice: VoiceModel
    @Environment(\.openURL) private var openURL

    private var session: VoiceSession { voice.session }

    var body: some View {
        // The close button sits under the real status bar of this phone (the safe area), not under the mockup's 58.
        GeometryReader { geo in screen(top: geo.safeAreaInsets.top) }
    }

    private func screen(top: CGFloat) -> some View {
        ZStack(alignment: .top) {
            background
            VStack(spacing: 0) {
                HStack {
                    Button { voice.showScreen = false } label: { RoundIcon(icon: .caretDown) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Back to Chat")
                        .accessibilityHint(session.isLive ? "The call goes on." : "")
                        .accessibilityIdentifier("voice-close")
                    Spacer(minLength: 0)
                }
                .padding(.top, top + VoiceTheme.closeTop)
                .padding(.leading, VoiceTheme.closeLeading)

                OrbView(state: session.state)
                    .contentShape(Circle())
                    .onTapGesture { Task { await session.interrupt() } }
                    .accessibilityElement()
                    .accessibilityLabel("Voice")
                    .accessibilityHint(session.isLive ? "Stops the voice." : "")
                    .accessibilityAddTraits(.isButton)
                    .accessibilityIdentifier("voice-orb")
                    .padding(.top, VoiceTheme.orbTop + (Theme.Metric.orbRingInsets.min() ?? 0))

                Text(word)
                    .themeText(Theme.Text.voiceState)
                    .foregroundStyle(Theme.Color.text.swiftUI)
                    .multilineTextAlignment(.center)
                    .padding(.top, VoiceTheme.stateTop + (Theme.Metric.orbRingInsets.min() ?? 0))
                    .fixedSize(horizontal: false, vertical: true)     // at the large sizes the text takes its lines, not "…"
                    .accessibilityIdentifier("voice-state")
                if let sub {
                    Text(sub)
                        .themeText(Theme.Text.voiceSub)
                        .foregroundStyle(Theme.Color.sec.swiftUI)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: VoiceTheme.subMaxWidth)
                        .padding(.top, VoiceTheme.subTop)
                        .fixedSize(horizontal: false, vertical: true)     // at the large sizes the text takes its lines, not "…"
                        .accessibilityIdentifier("voice-sub")
                }
                if let started = session.startedAt, session.isLive {
                    TimelineView(.periodic(from: started, by: 1)) { ctx in
                        Text("Chat · \(clock(ctx.date.timeIntervalSince(started)))")
                            .themeText(Theme.Text.voiceMeta)
                            .tracking(VoiceTheme.metaTracking * Theme.Text.voiceMeta.size)
                            .foregroundStyle(Theme.Color.dim.swiftUI)
                            .monospacedDigit()
                    }
                    .padding(.top, VoiceTheme.metaTop)
                    .accessibilityIdentifier("voice-meta")
                }
                if session.problem?.opensSettings == true {
                    Button("Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
                        .themeText(Theme.Text.link)
                        .foregroundStyle(Theme.Color.accent.swiftUI)
                        .padding(.top, VoiceTheme.metaTop)
                        .accessibilityIdentifier("voice-settings")
                }
                Spacer(minLength: 0)
            }
            controls
        }
        .ignoresSafeArea()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voice-screen")
    }

    private var background: some View {
        // radial-gradient(120% 60% at 50% 38%, accent 16%, transparent 70%): an ellipse of 1.2 W by 0.6 H.
        // A Canvas squeezes a circle of radius 1.2 W in y, so the fade has no edge.
        Canvas { gc, size in
            gc.fill(Path(CGRect(origin: .zero, size: size)), with: .color(Theme.Color.bg.swiftUI))
            let rx = size.width * VoiceTheme.glowWidth, ry = size.height * VoiceTheme.glowHeight
            let squeeze = ry / rx
            gc.scaleBy(x: 1, y: squeeze)
            let center = CGPoint(x: size.width / 2, y: size.height * VoiceTheme.glowCenterY / squeeze)
            gc.fill(Path(CGRect(x: 0, y: 0, width: size.width, height: size.height / squeeze)),
                    with: .radialGradient(Gradient(stops: [.init(color: VoiceTheme.glow.swiftUI, location: 0),
                                                           .init(color: VoiceTheme.glow.withAlphaComponent(0).swiftUI, location: VoiceTheme.glowStop)]),
                                          center: center, startRadius: 0, endRadius: rx))
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }

    private var controls: some View {
        VStack {
            Spacer(minLength: 0)
            HStack(spacing: Theme.Metric.voiceControlGap) {
                control(.microphoneSlash, on: session.muted, label: session.muted ? "Unmute" : "Mute", id: "voice-mute") { session.toggleMute() }
                    .disabled(!session.isLive)
                middle
                control(.speakerHigh, on: false, dim: voice.route.map { !$0.preferSpeaker } ?? false,
                        label: "Speaker", id: "voice-speaker") { voice.route?.toggleSpeaker() }
                    .simultaneousGesture(LongPressGesture().onEnded { _ in RoutePicker.show() })
                    .accessibilityValue(voice.route.map { $0.preferSpeaker ? "On" : "Off" } ?? "On")
                    .accessibilityHint("Touch and hold to pick the audio route.")
            }
            .padding(.bottom, Theme.Metric.voiceBottom)
        }
    }

    /// End while a call runs; Talk again after it ended.
    @ViewBuilder private var middle: some View {
        if session.isLive {
            Button { voice.end() } label: {
                IconView(.phoneDisconnectFill, size: VoiceTheme.endIcon)
                    .foregroundStyle(Color.white)
                    .frame(width: Theme.Metric.voiceEndControl, height: Theme.Metric.voiceEndControl)
                    .background(Circle().fill(Theme.Color.red.swiftUI).shadow(color: VoiceTheme.endShadow.swiftUI, radius: VoiceTheme.endShadowRadius, y: VoiceTheme.endShadowY))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("End the call")
            .accessibilityIdentifier("voice-end")
        } else {
            Button { voice.talk(project: nil) } label: {
                IconView(.waveformFill, size: VoiceTheme.endIcon)
                    .foregroundStyle(Theme.Color.accentInk.swiftUI)
                    .frame(width: Theme.Metric.voiceEndControl, height: Theme.Metric.voiceEndControl)
                    .background(Circle().fill(Theme.Color.accent.swiftUI))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Talk again")
            .accessibilityIdentifier("voice-again")
        }
    }

    private func control(_ icon: IconName, on: Bool, dim: Bool = false, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            IconView(icon, size: VoiceTheme.controlIcon)
                .foregroundStyle((on ? Theme.Color.accent : dim ? Theme.Color.sec : Theme.Color.text).swiftUI)
                .frame(width: Theme.Metric.voiceControl, height: Theme.Metric.voiceControl)
                .background(Circle().fill((on ? Theme.Color.accentSoft : VoiceTheme.controlFill).swiftUI))
                .overlay(Circle().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    /// The big word: the state, else why it did not start or why it ended.
    private var word: String {
        if let state = session.state { return session.held ? "On hold" : voiceStateWord(state, muted: session.muted) }
        if let p = session.problem { return p.title }
        return session.ended == nil ? "Voice" : "Voice ended"
    }

    /// The line under it: the title of the newest card (G13), or the text of a problem or an end.
    private var sub: String? {
        if session.isLive { return session.cards.last.map { "\u{201C}\($0.title)\u{201D}" } }
        if let p = session.problem { return p.text }
        return session.ended
    }

    private func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// The voice layer of Chat: the screen over Chat, the composer's voice button, the socket's voice events and
/// the app's life. ChatScreen draws it in its `// MARK: Voice` block.
struct VoiceLayer: View {
    let model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let voice = model.voice
        ZStack {
            if voice.showScreen {
                VoiceScreen(voice: voice)
                    // Over Chat: VoiceOver stays on the call; the escape gesture goes back to Chat (the call goes on).
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { voice.showScreen = false }
                    .transition(Motion.transition(.move(edge: .bottom)))
                    .zIndex(3)
            }
        }
        .animation(Motion.animation(.snappy(duration: 0.3)), value: voice.showScreen)
        // A tap on a notification closes the voice screen when no call is live; a live call keeps it (final review R8a).
        .onChange(of: model.push.open?.id) { _, id in if id != nil, !voice.session.isLive { voice.showScreen = false } }
        .task(id: model.client.map(ObjectIdentifier.init)) {
            Self.wire(model)
        }
        .onChange(of: scenePhase) { _, phase in
            let s = voice.session
            if phase == .background { s.appEnteredBackground() }
            if phase == .active { Task { await s.appBecameActive() } }
        }
        #if DEBUG
        // A screen check starts a call at launch: `-open voice`.
        .onAppear {
            let args = ProcessInfo.processInfo.arguments
            if let i = args.firstIndex(of: "-open"), args.dropFirst(i + 1).first == "voice" { voice.talk(project: nil) }
        }
        #endif
    }

    /// The client of the moment, and the socket's voice events (weak: `side` belongs to the model).
    private static func wire(_ model: AppModel) {
        model.voice.api.set(model.client)
        let voice = model.voice
        model.side.onVoice = { [weak voice] in voice?.apply($0) }
    }
}

/// "Voice · 0:42" in the status line while a call runs and its screen is closed. A tap opens the screen.
/// StatusLine has only the connection status, so this view finds the voice of the app by itself.
struct VoiceReturnButton: View {
    var body: some View {
        if let voice = VoiceModel.current, voice.session.isLive, !voice.showScreen, let started = voice.session.startedAt {
            Button { voice.showScreen = true } label: {
                TimelineView(.periodic(from: started, by: 1)) { ctx in
                    let s = max(0, Int(ctx.date.timeIntervalSince(started)))
                    Text("Voice · \(s / 60):\(String(format: "%02d", s % 60))")
                        .themeText(Theme.Text.status)
                        .foregroundStyle(Theme.Color.accent.swiftUI)
                        .monospacedDigit()
                        .lineLimit(1)
                }
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the call.")
            .accessibilityIdentifier("voice-return")
        }
    }
}
