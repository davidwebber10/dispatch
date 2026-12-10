import Foundation
import SQLite3
import Synchronization

/// The rows of Chat and a few values (the draft), in SQLite in the app's container. It holds no credential
/// and no secret of the Inbox. A revoke wipes it: the files go.
///
/// Each write goes to one serial queue, in order, and the caller does not wait for the disk. A read waits for
/// the writes before it (so it sees them); with no write pending (the first paint) it is fast. A wipe waits for
/// the writes before it, then removes the files: no write of before the wipe lands after it.
public final class ChatCache: Sendable {
    /// The newest rows that the cache keeps.
    public static let keep = 2000

    public struct OpenError: Error, Equatable { public let code: Int32; public let message: String }

    private let db: Mutex<OpaquePointer?>
    private let url: URL
    /// A database in memory only (`inMemory()`): no file is opened or removed.
    private let memory: Bool
    /// The queue of the file: two cache objects on one file share it, so each sees the other's writes in order.
    private let queue: DispatchQueue
    private static let queues = Mutex<[String: DispatchQueue]>([:])
    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    /// The form of the tables. A file with another `user_version` (another build) is deleted and started again.
    public static let schemaVersion: Int32 = 1

    /// Opens the file. A file that does not open, has another `user_version`, or fails to set up is deleted (with its
    /// WAL and SHM files) and started again: it is only a cache.
    /// `removeOnFailure` false (review 3, openCache: before the first unlock a file of the class "until first user
    /// authentication" cannot be opened, and it must not be deleted then): a file that does not open throws.
    public convenience init(url: URL, removeOnFailure: Bool = true) throws {
        try self.init(url: url, memory: false, removeOnFailure: removeOnFailure)
    }

    /// A cache in memory only, for one launch: the last fallback when no file can be opened (no crash path).
    public static func inMemory() throws -> ChatCache {
        try ChatCache(url: URL(fileURLWithPath: "/dispatch-memory-\(UUID().uuidString)"), memory: true, removeOnFailure: false)
    }

    private init(url: URL, memory: Bool, removeOnFailure: Bool) throws {
        if !memory { try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true) }
        let path = url.standardizedFileURL.path
        let queue = Self.queues.withLock { q in
            if let existing = q[path] { return existing }
            let made = DispatchQueue(label: "dispatch.chat-cache")
            q[path] = made
            return made
        }
        // On the file's queue: the writes of another cache object on this file are done first.
        let handle: OpaquePointer = try queue.sync {
            do { return try Self.open(url, memory: memory) } catch {
                guard removeOnFailure else { throw error }
                Self.removeFiles(url)
                return try Self.open(url, memory: memory)
            }
        }
        db = Mutex(handle)
        self.url = url
        self.memory = memory
        self.queue = queue
    }

    private static func open(_ url: URL, memory: Bool = false) throws -> OpaquePointer {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        let rc = sqlite3_open_v2(memory ? ":memory:" : url.path, &handle, flags, nil)
        guard rc == SQLITE_OK, let handle else {
            let message = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "no handle"
            sqlite3_close(handle)
            throw OpenError(code: rc, message: message)
        }
        func fail(_ message: String) -> OpenError {
            let e = OpenError(code: SQLITE_ERROR, message: message)
            sqlite3_close(handle)
            return e
        }
        sqlite3_busy_timeout(handle, 5000)
        guard sqlite3_exec(handle, "PRAGMA secure_delete = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;", nil, nil, nil) == SQLITE_OK else {
            throw fail(String(cString: sqlite3_errmsg(handle)))
        }
        var version: Int32 = -1, tables: Int32 = -1
        query(handle, "PRAGMA user_version", bind: { _ in }) { version = sqlite3_column_int($0, 0) }
        query(handle, "SELECT COUNT(*) FROM sqlite_master", bind: { _ in }) { tables = sqlite3_column_int($0, 0) }
        if version == schemaVersion { return handle }
        // Only an empty new file gets the tables; any other version is another build's file.
        guard version == 0, tables == 0 else { throw fail("schema version \(version), this build has \(schemaVersion)") }
        let setup = """
            BEGIN;
            CREATE TABLE rows (i INTEGER PRIMARY KEY, json BLOB NOT NULL);
            CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            PRAGMA user_version = \(schemaVersion);
            COMMIT;
            """
        guard sqlite3_exec(handle, setup, nil, nil, nil) == SQLITE_OK else { throw fail(String(cString: sqlite3_errmsg(handle))) }
        return handle
    }

    /// Deletes the file and its WAL and SHM files.
    static func removeFiles(_ url: URL) {
        for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: url.path + suffix) }
    }

    deinit { db.withLock { sqlite3_close($0); $0 = nil } }

    /// The newest `limit` rows, oldest first.
    public func tail(limit: Int) -> [ChatRow] {
        queue.sync { db.withLock { db in
            var out: [ChatRow] = []
            Self.query(db, "SELECT json FROM rows ORDER BY i DESC LIMIT ?", bind: { sqlite3_bind_int64($0, 1, Int64(limit)) }) { stmt in
                if let blob = sqlite3_column_blob(stmt, 0) {
                    let data = Data(bytes: blob, count: Int(sqlite3_column_bytes(stmt, 0)))
                    if let row = try? JSONDecoder().decode(ChatRow.self, from: data) { out.append(row) }
                }
            }
            return out.reversed()
        } }
    }

    /// Adds or replaces rows by `i`, then keeps the newest `keep`.
    public func upsert(_ rows: [ChatRow]) {
        guard !rows.isEmpty else { return }
        write { db in Self.transaction(db) { Self.insert(db, rows); Self.trim(db) } }
    }

    /// The rows become exactly these (a gap: the old rows do not join the new ones).
    public func replaceAll(with rows: [ChatRow]) {
        write { db in Self.transaction(db) { Self.replace(db, rows) } }
    }

    /// A run of rows of the tail (one run, in the order of `i`), so the cache stays one run with no gap: the run
    /// joins the cached rows when it overlaps them or follows them with no gap and reaches the newest cached row,
    /// or when it lies inside them. Else (a gap, or a log that started again) it replaces them.
    public func extend(with rows: [ChatRow]) {
        guard let first = rows.first?.i, let last = rows.last?.i else { return }
        write { db in
            Self.transaction(db) {
                let joins = Self.bounds(db).map { low, high in (first <= high + 1 && last >= high) || (first >= low && last <= high) } ?? true
                if joins { Self.insert(db, rows); Self.trim(db) } else { Self.replace(db, rows) }
            }
        }
    }

    /// A page of older rows: kept when it reaches the oldest cached row with no gap, else left out.
    public func prepend(_ rows: [ChatRow]) {
        guard let first = rows.first?.i, let last = rows.last?.i else { return }
        write { db in
            Self.transaction(db) {
                guard let (low, _) = Self.bounds(db) else { return }
                if last >= low - 1 && first <= low { Self.insert(db, rows); Self.trim(db) }
            }
        }
    }

    public func value(_ key: String) -> String? {
        queue.sync { db.withLock { db in
            var out: String?
            Self.query(db, "SELECT value FROM kv WHERE key = ?", bind: { sqlite3_bind_text($0, 1, key, -1, Self.transient) }) { stmt in
                if let c = sqlite3_column_text(stmt, 0) { out = String(cString: c) }
            }
            return out
        } }
    }

    /// nil deletes the key.
    public func set(_ key: String, _ value: String?) {
        write { db in
            if let value {
                Self.run(db, "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)") {
                    sqlite3_bind_text($0, 1, key, -1, Self.transient); sqlite3_bind_text($0, 2, value, -1, Self.transient)
                }
            } else {
                Self.run(db, "DELETE FROM kv WHERE key = ?") { sqlite3_bind_text($0, 1, key, -1, Self.transient) }
            }
        }
    }

    /// Waits for the writes before it, then removes the file and its WAL and SHM files and starts an empty one:
    /// no row and no value stays on the disk.
    public func wipe() {
        queue.sync {
            db.withLock { db in
                sqlite3_close(db)
                if !memory { Self.removeFiles(url) }
                db = try? Self.open(url, memory: memory)
            }
        }
    }

    /// A write, in order on the queue; the caller does not wait.
    private func write(_ body: @escaping @Sendable (OpaquePointer?) -> Void) {
        queue.async { [self] in db.withLock { body($0) } }
    }

    // MARK: - SQLite

    private static func transaction(_ db: OpaquePointer?, _ body: () -> Void) {
        sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil)
        body()
        sqlite3_exec(db, "COMMIT", nil, nil, nil)
    }

    private static func insert(_ db: OpaquePointer?, _ rows: [ChatRow]) {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO rows (i, json) VALUES (?, ?)", -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }
        let encoder = JSONEncoder()
        for row in rows {
            guard let data = try? encoder.encode(row) else { continue }
            sqlite3_reset(stmt)
            sqlite3_bind_int64(stmt, 1, Int64(row.i))
            _ = data.withUnsafeBytes { sqlite3_bind_blob(stmt, 2, $0.baseAddress, Int32($0.count), transient) }
            sqlite3_step(stmt)
        }
    }

    private static func replace(_ db: OpaquePointer?, _ rows: [ChatRow]) {
        sqlite3_exec(db, "DELETE FROM rows", nil, nil, nil)
        insert(db, rows)
        trim(db)
    }

    /// The oldest and the newest cached `i`; nil when there is no row.
    private static func bounds(_ db: OpaquePointer?) -> (Int, Int)? {
        var out: (Int, Int)?
        query(db, "SELECT MIN(i), MAX(i) FROM rows", bind: { _ in }) { stmt in
            if sqlite3_column_type(stmt, 0) != SQLITE_NULL { out = (Int(sqlite3_column_int64(stmt, 0)), Int(sqlite3_column_int64(stmt, 1))) }
        }
        return out
    }

    private static func trim(_ db: OpaquePointer?) {
        run(db, "DELETE FROM rows WHERE i < (SELECT i FROM rows ORDER BY i DESC LIMIT 1 OFFSET ?)") { sqlite3_bind_int64($0, 1, Int64(keep - 1)) }
    }

    private static func run(_ db: OpaquePointer?, _ sql: String, bind: (OpaquePointer?) -> Void) {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }
        bind(stmt)
        sqlite3_step(stmt)
    }

    private static func query(_ db: OpaquePointer?, _ sql: String, bind: (OpaquePointer?) -> Void, row: (OpaquePointer?) -> Void) {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }
        bind(stmt)
        while sqlite3_step(stmt) == SQLITE_ROW { row(stmt) }
    }
}
