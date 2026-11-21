import Foundation

/// The dedicated directory remains the recovery source after a failed deletion or restart.
@MainActor public struct RecordingFiles {
    public let directory: URL
    private let removeItem: (URL) throws -> Void
    public init(
        directory: URL,
        removeItem: @escaping (URL) throws -> Void = { try FileManager.default.removeItem(at: $0) }
    ) {
        self.directory = directory
        self.removeItem = removeItem
    }
    public func readAndRemove(_ url: URL) throws -> Data {
        let data = try Data(contentsOf: url)
        try remove(url)
        return data
    }
    public func cleanup() throws { try remove(directory) }
    private func remove(_ url: URL) throws {
        do { try removeItem(url) } catch CocoaError.fileNoSuchFile {}
    }
}
