import SwiftUI
import PhotosUI
import DispatchKit

/// The space at the bottom of Chat that the composer covers, in points from the bottom of the screen: the
/// composer, its gap to the edge (or to the keyboard), and the keyboard. The transcript reads it for its
/// bottom inset: `.onPreferenceChange(ComposerInsetKey.self) { … }` on ChatScreen.
struct ComposerInsetKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// The composer layer of Chat: it sits at the bottom of ChatScreen over the transcript, follows the
/// keyboard, and holds the plus menu. Empty space lets touches through to the transcript.
struct ComposerLayer: View {
    let model: AppModel
    @State private var composer: ComposerModel
    @State private var menu: Menu = .closed
    @State private var height: CGFloat = 0
    /// The part of the screen under the top of the keyboard; 0 when the keyboard is down.
    @State private var keyboard: CGFloat = 0
    @Environment(\.scenePhase) private var scenePhase

    enum Menu: Equatable { case closed, attach, projects }
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    /// The model sheet: a clear full-screen cover (so that it is over the top bar's buttons too) that holds the sheet.
    @State private var sheetCover = false
    @State private var sheetUp = false
    @State private var sheetData = ModelSheetData()

    init(model: AppModel) {
        self.model = model
        _composer = State(initialValue: ComposerModel(model: model))
    }

    var body: some View {
        // The layer reaches the bottom of the screen and does not take the keyboard's safe area: it follows the
        // keyboard's frame, in the keyboard's own spring, so the composer moves with the keyboard (no jump).
        let gap = keyboard > 0 ? keyboard + Theme.Metric.composerKeyboardGap : Theme.Metric.composerBottom
        Group {
            ZStack(alignment: .bottomLeading) {
                if menu != .closed {
                    Theme.Color.scrim.swiftUI
                        .ignoresSafeArea()
                        .onTapGesture { closeMenu() }
                        .accessibilityHidden(true)
                        .transition(.opacity)
                }
                VStack(alignment: .leading, spacing: Theme.Metric.attachMenuGap) {
                    if menu == .attach {
                        AttachMenu(project: composer.project?.name, photos: { open { showPhotos = true } }, camera: openCamera,
                                   files: { open { showFiles = true } }, projects: { menu = .projects })
                            .accessibilityElement(children: .contain)
                            .accessibilityLabel("Attach menu")
                            .accessibilityAction(.escape) { closeMenu() }
                            .padding(.leading, Theme.Metric.attachMenuLeading)
                            .transition(Motion.transition(.scale(scale: 0.9, anchor: .bottomLeading).combined(with: .opacity)))
                    }
                    if menu == .projects {
                        ProjectMenu(composer: composer) { closeMenu() }
                            .accessibilityElement(children: .contain)
                            .accessibilityLabel("Projects")
                            .accessibilityAction(.escape) { closeMenu() }
                            .padding(.leading, Theme.Metric.attachMenuLeading)
                            .transition(Motion.transition(.scale(scale: 0.9, anchor: .bottomLeading).combined(with: .opacity)))
                    }
                    ComposerView(composer: composer, menuOpen: menu != .closed, onPlus: togglePlus, onModel: openModel)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                }
                .padding(.horizontal, Theme.Metric.composerInset)
                .padding(.bottom, gap)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
            .preference(key: ComposerInsetKey.self, value: height + gap)
            // MARK: Composer inset (the transcript's bottom inset: the same value, to the transcript through the model)
            .onChange(of: height + gap, initial: true) { _, inset in model.chatBridge.setComposerInset(inset) }
        }
        .ignoresSafeArea(edges: .bottom)
        .ignoresSafeArea(.keyboard)
        .animation(Motion.animation(.snappy(duration: 0.25)), value: menu)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { keyboardMoved($0) }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { keyboardMoved($0, hide: true) }
        // MARK: Composer inset (a drag down on the transcript moves the keyboard: the composer follows the finger)
        .onChange(of: model.chatBridge.interactiveKeyboard) { _, height in
            guard let height, height != keyboard else { return }
            var t = Transaction()
            t.disablesAnimations = true
            withTransaction(t) { keyboard = height }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { composer.saveDraft() }
            // MARK: Dictation (the background stops a recording and keeps it; active again sends it)
            if phase == .background { composer.dictation.didEnterBackground() }
            if phase == .active { composer.dictation.didBecomeActive() }
        }
        // MARK: Notifications
        .onReceive(NotificationCenter.default.publisher(for: ReplyHandler.draftChanged)) { _ in composer.reloadDraft() }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 10, matching: .images, preferredItemEncoding: .current)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            let composer = composer
            Task { await Pickers.load(items, into: composer) }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: Pickers.fileTypes, allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            let composer = composer
            Task { await Pickers.load(urls, into: composer) }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker(onImage: { composer.addPhoto($0) }, onClose: { showCamera = false }).ignoresSafeArea()
        }
        .fullScreenCover(isPresented: $sheetCover) {
            BottomSheet(isPresented: $sheetUp) {
                ModelSheet(chat: composer.chat, data: sheetData) { sheetUp = false }
            }
            .presentationBackground(.clear)
            .preferredColorScheme(.dark)
            .onAppear { sheetUp = true }
            // Again when the client comes: a sheet that opens at the start (before the link) still gets the accounts.
            .task(id: model.client.map(ObjectIdentifier.init)) { await sheetData.load(model.client) }
        }
        .onChange(of: composer.showModelSheet) { _, show in if show { presentSheet() } }
        // A tap on a notification closes the model sheet, the camera, the pickers and the menus (final review R8a).
        .onChange(of: model.push.open?.id) { _, id in
            guard id != nil else { return }
            menu = .closed
            showPhotos = false
            showFiles = false
            showCamera = false
            if sheetCover {             // the cover goes now, before the Inbox hides the composer
                sheetUp = false
                withoutAnimation { sheetCover = false }
                composer.showModelSheet = false
            }
        }
        .onChange(of: sheetUp) { _, up in
            guard !up else { return }
            // The sheet slides down first; then the cover goes, with no animation of its own.
            Task {
                try? await Task.sleep(for: .milliseconds(300))
                withoutAnimation { sheetCover = false }
                composer.showModelSheet = false
            }
        }
        #if DEBUG
        .onAppear {
            AttachDemo.run(composer) { menu = .attach }
            // A screen check opens the sheet at launch: `-sheet model`.
            let args = ProcessInfo.processInfo.arguments
            if let i = args.firstIndex(of: "-sheet"), args.dropFirst(i + 1).first == "model" { composer.showModelSheet = true }
        }
        #endif
    }

    /// The keyboard's curve (7) is a spring; this spring has the same shape and length.
    static let keyboardSpring = Animation.interpolatingSpring(mass: 3, stiffness: 1000, damping: 500)

    private func keyboardMoved(_ note: Notification, hide: Bool = false) {
        var next: CGFloat = 0
        if !hide, let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
           let screen = (note.object as? UIScreen) ?? UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.screen }).first {
            next = max(0, screen.bounds.maxY - end.minY)
        }
        guard next != keyboard else { return }
        withAnimation(Self.keyboardSpring) { keyboard = next }
    }

    private func togglePlus() {
        if menu == .closed {
            dismissKeyboard()
            menu = .attach
        } else {
            closeMenu()
        }
    }

    private func closeMenu() { menu = .closed }

    /// Closes the menu, then shows a picker.
    private func open(_ show: () -> Void) {
        menu = .closed
        show()
    }

    private func openCamera() {
        menu = .closed
        if Pickers.hasCamera { showCamera = true } else { composer.refuse(Pickers.noCameraText) }
    }

    private func openModel() {
        dismissKeyboard()
        composer.showModelSheet = true
    }

    private func presentSheet() {
        guard !sheetCover else { return }
        // The settings again, in case a broadcast was missed (the web asks when its card opens).
        let chat = composer.chat
        Task { await chat.loadSettings() }
        withoutAnimation { sheetCover = true }
    }

    private func withoutAnimation(_ body: () -> Void) {
        var t = Transaction()
        t.disablesAnimations = true
        withTransaction(t, body)
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}
