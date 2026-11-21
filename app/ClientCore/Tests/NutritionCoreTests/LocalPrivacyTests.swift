import Foundation
import Testing

@testable import NutritionCore

private final class FailingDeletionVault: TokenVault, @unchecked Sendable {
    private let lock = NSLock()
    private var value = ""
    private var failure = false
    func failDeletion(_ value: Bool) { lock.withLock { failure = value } }
    func read() -> String { lock.withLock { value } }
    func write(_ value: String) { lock.withLock { self.value = value } }
    func delete() throws {
        try lock.withLock {
            if failure { throw TrackerError.persistence }
            value = ""
        }
    }
}

private func privacyDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}

@Test func failedKeychainDeletionCannotRestoreThePriorAccountAfterRestart() async throws {
    let directory = try privacyDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let marker = LogoutFile(url: directory.appendingPathComponent("logout"))
    let vault = FailingDeletionVault()
    let transport = Transport()
    let session = CloudSession(vault: vault, transport: transport, logout: marker)
    try await session.authorize(code: "a", verifier: "v")
    vault.failDeletion(true)
    do {
        try await session.signOut()
        Issue.record("A failed deletion cannot report successful sign-out")
    } catch { #expect(error as? TrackerError == .persistence) }
    #expect(try marker.pending())
    #expect(!vault.read().isEmpty)
    let restarted = CloudSession(vault: vault, transport: transport, logout: marker)
    #expect(!(await restarted.signedIn))
    do {
        _ = try await restarted.access()
        Issue.record("Restoration must be blocked while cleanup is pending")
    } catch { #expect(error as? TrackerError == .signedOut) }
    do {
        try await restarted.authorize(code: "b", verifier: "v")
        Issue.record("A new account cannot bypass pending device cleanup")
    } catch { #expect(error as? TrackerError == .localCleanup) }
    vault.failDeletion(false)
    try await restarted.signOut()
    #expect(!(try marker.pending()))
    #expect(vault.read().isEmpty)
    try await restarted.authorize(code: "b", verifier: "v")
    #expect(await restarted.signedIn)
}

@Test func pendingLocalCacheCleanupKeepsRestorationBlockedAfterTokensAreRemoved() async throws {
    let directory = try privacyDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let marker = LogoutFile(url: directory.appendingPathComponent("logout"))
    let vault = Vault()
    let session = CloudSession(vault: vault, transport: Transport(), logout: marker)
    try await session.authorize(code: "a", verifier: "v")
    try await session.signOut(keepPending: true)
    #expect(vault.read().isEmpty)
    #expect(try marker.pending())
    let restarted = CloudSession(vault: vault, transport: Transport(), logout: marker)
    #expect(!(await restarted.signedIn))
    try await restarted.completeSignOut()
    #expect(!(try marker.pending()))
}

private struct UnwritableLogoutState: LogoutState {
    func pending() -> Bool { false }
    func setPending(_ value: Bool) throws { throw TrackerError.persistence }
}

@Test func markerFailureStillAttemptsCredentialDeletion() async throws {
    let vault = Vault()
    let session = CloudSession(
        vault: vault, transport: Transport(), logout: UnwritableLogoutState())
    try await session.authorize(code: "a", verifier: "v")
    do { try await session.signOut() } catch {}
    #expect(vault.read().isEmpty)
    #expect(!(await session.signedIn))
}

@MainActor private final class UnwritableCache: EntryPersistence {
    let initial: DatabaseSnapshot
    init(_ initial: DatabaseSnapshot) { self.initial = initial }
    func load() throws -> DatabaseSnapshot { initial }
    func save(_ snapshot: DatabaseSnapshot) throws { throw TrackerError.persistence }
}

@Test @MainActor func cacheDeletionFailureClearsVisibleDataAndExposesRetry() throws {
    var snapshot = DatabaseSnapshot()
    let entry = EntryRecord(
        input: "Private meal", source: .text, day: .init(key: "2026-11-13", timeZoneID: "UTC"))
    snapshot.entries = [entry]
    snapshot.composer.text = "Private draft"
    let engine = try MealEngine(persistence: UnwritableCache(snapshot), api: MealService(entry))
    #expect(throws: TrackerError.persistence) { try engine.resetAccount() }
    #expect(engine.state.entries.isEmpty)
    #expect(engine.state.composer.text.isEmpty)
    #expect(engine.globalIssue == .persistence)
}

@Test func migrationArchiveIsExcludedFromBackupAndCleanupDoesNotHideFileErrors() throws {
    let directory = try privacyDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let archive = MigrationArchive(url: directory.appendingPathComponent("migration.json"))
    let entry = EntryRecord(
        input: "Old meal", source: .text, day: .init(key: "2026-11-13", timeZoneID: "UTC"))
    try archive.write([entry])
    #expect(FileManager.default.fileExists(atPath: archive.url.path))
    #expect(
        try archive.url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
            == true)
    try archive.remove()
    try archive.remove()
    #expect(!FileManager.default.fileExists(atPath: archive.url.path))
    let blockedParent = directory.appendingPathComponent("not-a-directory")
    try Data("file".utf8).write(to: blockedParent)
    let invalid = MigrationArchive(url: blockedParent.appendingPathComponent("migration.json"))
    #expect(throws: (any Error).self) { try invalid.remove() }
}

@Test func serverAdmissionAndQuotaErrorsHaveSpecificClientMessages() {
    #expect(TrackerError.remote("too_many_requests") == .rateLimited(nil))
    #expect(TrackerError.remote("storage_quota") == .storageQuota)
    #expect(TrackerError.remote("storage_unavailable") == .connection)
}

@Test func migrationArchivesPreserveMealsAndSpendingAndRejectCorruption() throws {
    let directory = try privacyDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let archive = MigrationArchive(url: directory.appendingPathComponent("migration.json"))
    let entry = EntryRecord(input: "meal", source: .text, day: ConsumptionDay(date: Date()))
    var ledger = SpendLedger()
    ledger.record(UsageCharge(id: "receipt", kind: .analysis, costUSD: Decimal(string: "0.0123")))
    try archive.write([entry])
    try archive.writeSpending(ledger)
    #expect(try archive.read() == [entry])
    #expect(try archive.readSpending() == ledger)
    try Data("invalid archive".utf8).write(to: archive.url)
    #expect(throws: (any Error).self) { try archive.read() }
    #expect(try archive.readSpending() == ledger)
    try archive.remove()
    #expect(!FileManager.default.fileExists(atPath: archive.url.path))
    #expect(!FileManager.default.fileExists(atPath: archive.spendingURL.path))
}

@Test func migrationArchivesKeepExactDatesAndReadMillisecondArchives() throws {
    let directory = try privacyDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let archive = MigrationArchive(url: directory.appendingPathComponent("migration.json"))
    let day = ConsumptionDay(key: "2026-12-02", timeZoneID: "UTC")
    let entries = (0..<1000).map { index in
        EntryRecord(
            input: "meal \(index)", source: .text, day: day,
            date: Date(timeIntervalSinceReferenceDate: 816_000_000 + Double(index) * 0.0017))
    }
    try archive.write(entries)
    #expect(try archive.read() == entries)

    let legacy = EntryRecord(
        input: "legacy meal", source: .text, day: day,
        date: Date(timeIntervalSince1970: 1_764_633_600.25))
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .millisecondsSince1970
    try encoder.encode([legacy]).write(to: archive.url)
    let read = try #require(try archive.read().first)
    #expect(read.originalInput == legacy.originalInput)
    #expect(abs(read.createdAt.timeIntervalSince(legacy.createdAt)) < 0.000_001)
    #expect(abs(read.consumedAt.timeIntervalSince(legacy.consumedAt)) < 0.000_001)
}
