import Foundation

public protocol LogoutState: Sendable {
    func pending() throws -> Bool
    func setPending(_ value: Bool) throws
}

public struct LogoutFile: LogoutState {
    public let url: URL
    public init(url: URL) { self.url = url }
    public func pending() throws -> Bool {
        do {
            _ = try Data(contentsOf: url)
            return true
        } catch CocoaError.fileReadNoSuchFile { return false }
    }
    public func setPending(_ value: Bool) throws {
        if value {
            try Data("logout-pending".utf8).write(
                to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            try markExcludedFromBackup(url)
        } else {
            try removePrivateFile(url)
        }
    }
}

public struct MigrationArchive: Sendable {
    public let url: URL
    public init(url: URL) { self.url = url }
    public func write(_ entries: [EntryRecord]) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        try encoder.encode(entries).write(
            to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try markExcludedFromBackup(url)
    }
    public func excludeFromBackup() throws {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        try markExcludedFromBackup(url)
    }
    public func remove() throws { try removePrivateFile(url) }
}

private func markExcludedFromBackup(_ url: URL) throws {
    var target = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try target.setResourceValues(values)
}
private func removePrivateFile(_ url: URL) throws {
    do { try FileManager.default.removeItem(at: url) } catch CocoaError.fileNoSuchFile {}
}
