import UIKit
import ImageIO
import Observation
import DispatchKit

/// The transcript's part of Task 26: the sends of the Outbox after the rows (one item `pending:<clientId>` each, before
/// the live row), the line `turn-error` after a turn that failed, and the send budget.
///
/// A send's bubble has the layout of its row to be. When its row arrives, the row takes the bubble's place in the same
/// snapshot, at the same height. A send that the Outbox confirmed stays drawn until its row is drawn (a row after a gap
/// waits for a resync), for 5 seconds at most. The images of a send are drawn from its own data; its row shows the
/// same thumbnails.
struct SendState {
    /// The sends that the last render drew, by item id.
    var drawn: [String: SendRow] = [:]
    /// The text of a Retry of a failed turn that the daemon refused.
    var turnRetryError: String?
    /// The media name of a row (or of a send) and the send image it shows.
    var localImages: [String: (clientId: String, index: Int)] = [:]
    let thumbs = NSCache<NSString, UIImage>()
    /// The time of the first render that put a send's cell on screen after the last tap on Send.
    var visibleAt: CFTimeInterval?
    var observing = false
}

extension TranscriptController {
    /// How long a confirmed send stays drawn while its row is not.
    static let sendHoldSeconds: TimeInterval = 5

    // MARK: - Set up

    func setUpSends() {
        model.chatBridge.onSend = { [weak self] in self?.showSent() }
        observeOutbox()
    }

    /// A change of the Outbox draws again (one render for each run of the loop, as for the store).
    private func observeOutbox() {
        withObservationTracking {
            _ = model.outbox.pending
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.observeOutbox()
                self?.scheduleRender()
            }
        }
    }

    /// The composer added a send: one render now, at the bottom. The bubble is on screen in the frame of the tap.
    func showSent() {
        guard isViewLoaded, let cv = collectionView else { return }
        sendState.visibleAt = nil
        render()
        cv.layoutIfNeeded()
        scrollToLatest(animated: false)
        cv.layoutIfNeeded()
        noteVisibleSend()
    }

    // MARK: - The rows

    /// The nodes of the store, then the sends that no drawn row confirms, then the line of a failed turn. Only at the
    /// tail: a window of a search jump shows no send.
    func withSends(_ nodes: [RowNode]) -> [RowNode] {
        guard store.atTail else { sendState.drawn = [:]; return nodes }
        let outbox = model.outbox
        let tail = store.rows.suffix(ChatStore.page)
        let known = Set(tail.compactMap(\.clientId))
        var sends = outbox.pending.filter { !known.contains($0.clientId) }.map { (row: SendRow($0), createdAt: $0.createdAt) }
        // A confirmed send whose row is not drawn yet keeps its place.
        let now = Date()
        let pendingIds = Set(sends.map(\.row.clientId))
        for c in outbox.recentlyConfirmed where !known.contains(c.clientId) && !pendingIds.contains(c.clientId)
            && now.timeIntervalSince(c.at) < Self.sendHoldSeconds && sendState.drawn["pending:\(c.clientId)"] != nil {
            sends.append((c.row, c.createdAt))
        }
        sends.sort { $0.createdAt < $1.createdAt }
        // The rows of confirmed sends show the thumbnails that their bubbles drew (no flash of an empty tile).
        for c in outbox.recentlyConfirmed where !c.row.images.isEmpty {
            guard let row = tail.last(where: { $0.clientId == c.clientId }) else { continue }
            for (k, name) in row.media.filter({ ConvItems.isImage(media: $0) }).enumerated() where k < c.row.images.count {
                sendState.localImages[name] = (c.clientId, k)
            }
        }
        var out = nodes
        var live: RowNode?
        if case .live? = out.last { live = out.removeLast() }
        var drawn: [String: SendRow] = [:]
        for (row, _) in sends {
            drawn["pending:\(row.clientId)"] = row
            for (k, name) in row.images.enumerated() { sendState.localImages[name] = (row.clientId, k) }
            out.append(.send(row))
        }
        sendState.drawn = drawn
        if let live { out.append(live) }
        if store.turn.status == .failed {
            out.append(.turnError(RowSizer.turnErrorText(store.turn.error, retryError: sendState.turnRetryError)))
        } else {
            sendState.turnRetryError = nil
        }
        return out
    }

    // MARK: - Cells

    func fillSend(_ cell: PendingBubbleCell, _ id: String) {
        cell.show(sendState.drawn[id])
        let clientId = String(id.dropFirst("pending:".count))
        cell.onRetry = { [weak self] in self?.retrySend(clientId) }
        cell.onDiscard = { [weak self] in self?.model.outbox.discard(clientId) }
    }

    func fillTurnError(_ cell: TurnErrorCell) {
        cell.onRetry = { [weak self] in self?.retryTurn() }
    }

    /// Retry: the same body with the same `clientId`. When the daemon may take it as a new message (no capability, or
    /// past its 10-minute window), the owner says yes first.
    func retrySend(_ clientId: String) {
        let outbox = model.outbox
        guard outbox.retryNeedsConfirmation(clientId) else {
            Task { await SendWork.retry(outbox, clientId) }
            return
        }
        let alert = UIAlertController(title: nil, message: Outbox.sendAgainQuestion, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(UIAlertAction(title: "Send again", style: .default) { _ in Task { await SendWork.retry(outbox, clientId) } })
        present(alert, animated: true)
    }

    /// Retry of a failed turn: `POST /api/endless/retry`. The line goes when the turn starts; a refusal says why.
    func retryTurn() {
        let api = model.composerAPI
        sendState.turnRetryError = nil
        Task { @MainActor [weak self] in
            do {
                try await api.retry()
            } catch {
                self?.sendState.turnRetryError = "Retry failed: \(ComposerModel.errorText(error))"
                Haptics.shared.play(.error)
                self?.render()
            }
        }
    }

    // MARK: - Images of a send

    /// The thumbnail of a send's image (also in its confirmed row, from the thumbnail that its bubble drew). False for
    /// a name of the daemon's media, and for a confirmed send whose thumbnail was not drawn (the daemon's media loads).
    func sendThumbnail(_ name: String, done: @escaping @MainActor (UIImage?) -> Void) -> Bool {
        if let image = sendState.thumbs.object(forKey: name as NSString) { done(image); return true }
        guard let source = sendState.localImages[name] else { return false }
        let outbox = model.outbox
        if let c = outbox.recentlyConfirmed.first(where: { $0.clientId == source.clientId }), source.index < c.row.images.count {
            guard let image = sendState.thumbs.object(forKey: c.row.images[source.index] as NSString) else { return false }
            done(image)
            return true
        }
        guard let send = outbox.pending.first(where: { $0.clientId == source.clientId }),
              source.index < send.body.images.count else { return false }
        let base64 = send.body.images[source.index].data
        let side = Theme.Metric.mediaTile * traitCollection.displayScale
        Task { @MainActor [weak self] in
            let image = await Task.detached(priority: .userInitiated) { Self.thumbnail(base64: base64, pixels: side) }.value
            if let image { self?.sendState.thumbs.setObject(image, forKey: name as NSString) }
            done(image)
        }
        return true
    }

    nonisolated static func thumbnail(base64: String, pixels: CGFloat) -> UIImage? {
        guard let data = Data(base64Encoded: base64), let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                        kCGImageSourceThumbnailMaxPixelSize: max(1, Int(pixels * 2))]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }

    // MARK: - The send budget

    /// Records the first time a send's cell is on screen after the last tap.
    func noteVisibleSend() {
        guard sendState.visibleAt == nil, let cv = collectionView else { return }
        // The newest send: the cell of the tap, not one of an earlier send.
        guard let newest = model.outbox.pending.last.map({ "pending:\($0.clientId)" }) else { return }
        let ids = cv.indexPathsForVisibleItems.compactMap { $0.item < rows.count ? rows[$0.item].id : nil }
        if ids.contains(newest) { sendState.visibleAt = CACurrentMediaTime() }
    }

    /// The display frames from the tap on Send (`submit()`) to the first layout with a cell whose id starts with the
    /// prefix; `Int.max` when none showed. A cell placed in the run of the tap shows in the next frame: 0.
    func framesUntilVisible(idPrefix: String) -> Int {
        guard let start = model.chatBridge.submitAt, let cv = collectionView else { return .max }
        let ids = cv.indexPathsForVisibleItems.compactMap { $0.item < rows.count ? rows[$0.item].id : nil }
        guard ids.contains(where: { $0.hasPrefix(idPrefix) }), let at = sendState.visibleAt else { return .max }
        let fps = Double(view.window?.windowScene?.screen.maximumFramesPerSecond ?? 60)
        return Int(((at - start) * fps).rounded(.down))
    }

    /// The milliseconds from the tap to the cell (the report of the budget test).
    var msUntilSendVisible: Double? {
        guard let start = model.chatBridge.submitAt, let at = sendState.visibleAt else { return nil }
        return (at - start) * 1000
    }
}
