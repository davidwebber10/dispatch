import Foundation

/// The file in which the built-in node keeps its keys.
public let tailscaleStateFileName = "tailscaled.state"

/// The node's state folder and its state file (when it is there): the file protection
/// `completeUntilFirstUserAuthentication`, and excluded from backups (review F10j). The node writes the file
/// again (a new file each time), so the app calls this at each start and when the node is on the tailnet.
/// (The simulator keeps no protection class; `fileManager` lets a test see the request.)
public func secureTailscaleStateFolder(_ folder: URL, fileManager fm: FileManager = .default) throws {
    let protection: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    try fm.createDirectory(at: folder, withIntermediateDirectories: true, attributes: protection)
    var items = [folder]
    let state = folder.appendingPathComponent(tailscaleStateFileName)
    if fm.fileExists(atPath: state.path) { items.append(state) }
    for item in items {
        try fm.setAttributes(protection, ofItemAtPath: item.path)
        var url = item
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
    }
}
