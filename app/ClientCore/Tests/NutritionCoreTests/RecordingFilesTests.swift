import Foundation
import Testing

@testable import NutritionCore

@Test @MainActor func recordingIsRemovedBeforeReadReturnsAndCleanupIsRepeatable() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let url = directory.appendingPathComponent("synthetic.wav")
    let data = Data(repeating: 7, count: 128)
    try data.write(to: url)
    let files = RecordingFiles(directory: directory)
    #expect(try files.readAndRemove(url) == data)
    #expect(!FileManager.default.fileExists(atPath: url.path))
    try files.cleanup()
    try files.cleanup()
}

@Test @MainActor func recordingDeletionFailureRemainsDiscoverableUntilRetrySucceeds() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let url = directory.appendingPathComponent("synthetic.wav")
    try Data(repeating: 7, count: 128).write(to: url)
    var failing = true
    let files = RecordingFiles(directory: directory) { target in
        if failing { throw CocoaError(.fileWriteNoPermission) }
        try FileManager.default.removeItem(at: target)
    }
    #expect(throws: (any Error).self) { try files.readAndRemove(url) }
    #expect(throws: (any Error).self) { try files.cleanup() }
    #expect(FileManager.default.fileExists(atPath: url.path))
    failing = false
    try files.cleanup()
    #expect(!FileManager.default.fileExists(atPath: url.path))
}

@Test @MainActor func partialOrphanCleanupCanBeRetriedAfterRecreatingTheFileManager() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let directory = root.appendingPathComponent("audio")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let first = directory.appendingPathComponent("first.wav")
    let remaining = directory.appendingPathComponent("remaining.wav")
    try Data(repeating: 7, count: 128).write(to: first)
    try Data(repeating: 8, count: 128).write(to: remaining)
    let failing = RecordingFiles(directory: directory) { _ in
        try FileManager.default.removeItem(at: first)
        throw CocoaError(.fileWriteNoPermission)
    }
    #expect(throws: (any Error).self) { try failing.cleanup() }
    #expect(FileManager.default.fileExists(atPath: remaining.path))
    // A new instance discovers the same directory without needing the old in-memory path.
    try RecordingFiles(directory: directory).cleanup()
    #expect(!FileManager.default.fileExists(atPath: directory.path))

    let invalidParent = root.appendingPathComponent("not-a-directory")
    try Data([7]).write(to: invalidParent)
    #expect(throws: (any Error).self) {
        try RecordingFiles(directory: invalidParent.appendingPathComponent("audio")).cleanup()
    }
}
