import UIKit
import DispatchKit

/// "View file" of a shelf: the file as the Mac has it now, in mono (`GET /api/sessions/<project>/files/read`).
/// An error answer shows its text. The first 200,000 characters show; Copy takes all.
final class FileSheet: UIViewController {
    struct Answer: Decodable, Sendable { var content: String?; var path: String?; var binary: Bool? }

    private let client: DaemonClient
    private let project: String
    private let path: String
    private let text = UITextView()
    private let status = UILabel()
    private var content = ""

    init(client: DaemonClient, project: String, path: String) {
        self.client = client
        self.project = project
        self.path = path
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = Theme.Color.sheet
        title = (path as NSString).lastPathComponent
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Copy", image: IconName.copy.menuImage, primaryAction: UIAction { [weak self] _ in
            guard let self, !self.content.isEmpty else { return }
            UIPasteboard.general.string = self.content
        })
        text.isEditable = false
        text.backgroundColor = .clear
        text.font = Theme.Font.shelfText()
        text.textColor = Theme.Color.body
        text.textContainerInset = UIEdgeInsets(top: Theme.Metric.shelfTextPaddingV, left: Theme.Metric.shelfTextPaddingH,
                                               bottom: Theme.Metric.shelfTextPaddingV, right: Theme.Metric.shelfTextPaddingH)
        text.accessibilityIdentifier = "file-text"
        status.font = Theme.Font.shelfPrompt()
        status.textColor = Theme.Color.sec
        status.numberOfLines = 0
        status.textAlignment = .center
        status.text = "Loading"
        for v in [text, status] { v.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(v) }
        NSLayoutConstraint.activate([
            text.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor), text.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            text.leadingAnchor.constraint(equalTo: view.leadingAnchor), text.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            status.centerYAnchor.constraint(equalTo: view.centerYAnchor), status.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            status.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
        ])
        load()
    }

    private func load() {
        let (client, project, path) = (client, project, path)
        Task { @MainActor [weak self] in
            do {
                let enc = project.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? project
                let a: Answer = try await client.get("/api/sessions/\(enc)/files/read", query: ["path": path])
                guard let self else { return }
                if a.binary == true { self.status.text = "This file is not text."; return }
                self.content = a.content ?? ""
                let clip = await Task.detached { clipForShelf(a.content ?? "") }.value
                self.text.text = clip.more > 0 ? clip.text + "\n\n+\(clip.more.formatted()) more characters" : clip.text
                self.status.isHidden = true
            } catch DaemonError.http(_, let error, _) {
                self?.status.text = error
            } catch {
                self?.status.text = "Could not read the file."
            }
        }
    }
}
