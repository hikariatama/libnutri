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
    // Dates are stored as seconds since the reference date, which round-trips exactly.
    // Milliseconds since 1970 did not: the Double conversion changed about half of the dates.
    public func write(_ entries: [EntryRecord]) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .deferredToDate
        try encoder.encode(entries).write(
            to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try markExcludedFromBackup(url)
    }
    public func read() throws -> [EntryRecord] {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { source in
            let value = try source.singleValueContainer().decode(Double.self)
            // Earlier archives hold milliseconds since 1970, which exceed 1e11 after 1973;
            // seconds since 2001 stay below it until the year 5000.
            return value > 1e11
                ? Date(timeIntervalSince1970: value / 1000)
                : Date(timeIntervalSinceReferenceDate: value)
        }
        return try decoder.decode([EntryRecord].self, from: Data(contentsOf: url))
    }
    public func writeSpending(_ ledger: SpendLedger) throws {
        try JSONEncoder().encode(ledger).write(
            to: spendingURL,
            options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try markExcludedFromBackup(spendingURL)
    }
    public var spendingURL: URL { url.appendingPathExtension("spending") }
    public func readSpending() throws -> SpendLedger {
        try JSONDecoder().decode(SpendLedger.self, from: Data(contentsOf: spendingURL))
    }
    public func excludeFromBackup() throws {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        try markExcludedFromBackup(url)
        if FileManager.default.fileExists(atPath: spendingURL.path) {
            try markExcludedFromBackup(spendingURL)
        }
    }
    public func remove() throws {
        try removePrivateFile(url)
        try removePrivateFile(spendingURL)
    }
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
