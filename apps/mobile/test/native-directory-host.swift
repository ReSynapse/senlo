// HOST session-engine proof only. Compile alongside the actual unmodified
// SenloArchiveDirectorySession.swift after its owner freezes it. No UIKit,
// Expo/picker, sandbox entitlement, physical device or provider claim is made.
import Foundation
import CryptoKit
import Darwin

private enum SmokeFailure: Error { case failed }
private func require(_ ok: @autoclosure () throws -> Bool) throws {
  if try ok() == false { throw SmokeFailure.failed }
}
private func refuses(_ expected: ArchiveDirectoryFailure, _ body: () throws -> Void) throws {
  var actual: ArchiveDirectoryFailure?
  do { try body() } catch let error as ArchiveDirectoryFailure { actual = error }
  try require(actual == expected)
}
private struct Census {
  let entries: [[String: Any]]
  let identity: String
  let pages: Int
  let largestBytes: Int
  var tokens: [String: String] {
    Dictionary(uniqueKeysWithValues: entries.map { ($0["path"] as! String, $0["token"] as! String) })
  }
}

private func census(_ session: SenloArchiveDirectorySession, token: String? = nil) throws -> Census {
  let opened = try session.openChildren(token)
  guard let cursor = opened["cursor"] as? String,
    let identity = opened["identity"] as? String else { throw SmokeFailure.failed }
  var all = [[String: Any]](), pages = 0, largest = 0
  while true {
    let page = try session.nextChildren(cursor)
    guard let entries = page["entries"] as? [[String: Any]], let done = page["done"] as? Bool else {
      throw SmokeFailure.failed
    }
    try require(entries.count <= 32 && (done || !entries.isEmpty))
    var encodedBytes = 43
    for entry in entries {
      guard let kind = entry["kind"] as? String, let path = entry["path"] as? String,
        let locator = entry["token"] as? String else { throw SmokeFailure.failed }
      let weight = 121 + 2 * (kind.utf16.count + path.utf16.count + locator.utf16.count)
        - (entry["size"] is NSNull ? 8 : 0) - (entry["lastModified"] is NSNull ? 8 : 0)
      try require(weight <= 512 * 1024 && locator.utf8.count <= 256 * 1024)
      encodedBytes += weight
    }
    try require(encodedBytes <= 1024 * 1024)
    largest = max(largest, encodedBytes)
    pages += 1
    all.append(contentsOf: entries)
    if done { break }
    try require(pages <= 10000) // A broken EOF cannot hang this owned harness.
  }
  try session.closeChildren(cursor)
  return Census(entries: all, identity: identity, pages: pages, largestBytes: largest)
}

private func entry(_ census: Census, _ path: String) throws -> String {
  guard let token = census.entries.first(where: { $0["path"] as? String == path })?["token"] as? String else {
    throw SmokeFailure.failed
  }
  return token
}

@main @MainActor private struct ProtonHostSessionSmoke {
  private static var phase = "setup"
  static func main() {
    do { try run() }
    catch {
      // Never print localized Cocoa/provider errors or private temporary paths.
      print("{\"hostSessionEngine\":true,\"phase\":\"\(phase)\",\"result\":\"failed\"}")
      exit(1)
    }
  }

  private static func run() throws {
    let fs = FileManager.default
    let owned = fs.temporaryDirectory.appendingPathComponent("senlo-proton-host-smoke-\(UUID().uuidString)", isDirectory: true)
    try fs.createDirectory(at: owned, withIntermediateDirectories: false)
    defer { try? fs.removeItem(at: owned) }
    func directory(_ name: String) throws -> URL {
      let url = owned.appendingPathComponent(name, isDirectory: true)
      try fs.createDirectory(at: url, withIntermediateDirectories: false)
      return url
    }
    func selected(_ root: URL) throws -> SenloArchiveDirectorySession {
      try SenloArchiveDirectorySession(handle: UUID().uuidString.lowercased(), root: root)
    }

    phase = "wide_pages_and_two_censuses"
    let wide = try directory("wide")
    for index in 0..<2048 {
      let file = wide.appendingPathComponent(String(format: "file-%04d.eml", index))
      try Data().write(to: file)
    }
    let wideSession = try selected(wide)
    defer { wideSession.close() }
    let first = try census(wideSession), second = try census(wideSession)
    try require(first.entries.count == 2048 && first.pages == 65)
    try require(first.tokens == second.tokens && first.identity == second.identity)
    try wideSession.verifyDirectory(nil)
    let emptyToken = try entry(first, "file-0000.eml")
    try require(try wideSession.read(emptyToken, start: 0, end: 0).isEmpty)

    phase = "nested_binary_and_seek_bounds"
    let nested = try directory("nested")
    let child = nested.appendingPathComponent("Unicode 雪", isDirectory: true)
    try fs.createDirectory(at: child, withIntermediateDirectories: false)
    let everyByte = Data((0..<256).map { UInt8($0) })
    let largeBytes = Data((0..<(1024 * 1024 + 1)).map { UInt8($0 % 256) })
    try everyByte.write(to: child.appendingPathComponent("all-bytes.bin"))
    try largeBytes.write(to: child.appendingPathComponent("large.unknown"))
    try Data().write(to: child.appendingPathComponent("empty.unknown"))
    let nestedSession = try selected(nested)
    defer { nestedSession.close() }
    let rootCensus = try census(nestedSession)
    try require(rootCensus.entries.count == 1)
    let directoryToken = try entry(rootCensus, "Unicode 雪")
    let children = try census(nestedSession, token: directoryToken)
    try require(children.entries.count == 3)
    let binary = try entry(children, "Unicode 雪/all-bytes.bin")
    for (start, end) in [(0, 0), (0, 1), (0, 256), (17, 251), (255, 256)] {
      let bytes = try nestedSession.read(binary, start: Double(start), end: Double(end))
      try require(bytes == everyByte.subdata(in: start..<end))
    }
    let large = try entry(children, "Unicode 雪/large.unknown")
    let maximum = try nestedSession.read(large, start: 0, end: Double(1024 * 1024))
    let tail = try nestedSession.read(large, start: Double(1024 * 1024), end: Double(1024 * 1024 + 1))
    try require(maximum == largeBytes.prefix(1024 * 1024) && tail == Data([0]))
    let empty = try entry(children, "Unicode 雪/empty.unknown")
    try require(try nestedSession.read(empty, start: 0, end: 0).isEmpty)
    try nestedSession.verifyDirectory(directoryToken)
    try nestedSession.verifyDirectory(nil)
    let binaryHash = SHA256.hash(data: try nestedSession.read(binary, start: 0, end: 256))
    try require(binaryHash == SHA256.hash(data: everyByte))
    let rangeSession = try selected(nested)
    defer { rangeSession.close() }
    let rangeRoot = try census(rangeSession)
    let rangeChildren = try census(rangeSession, token: entry(rangeRoot, "Unicode 雪"))
    let rangeToken = try entry(rangeChildren, "Unicode 雪/large.unknown")
    try refuses(.invalid) { _ = try rangeSession.read(rangeToken, start: 0, end: Double(1024 * 1024 + 1)) }

    phase = "cross_handle_and_cancel"
    let peer = try selected(wide)
    defer { peer.close() }
    try refuses(.invalid) { _ = try peer.read(emptyToken, start: 0, end: 0) }
    try require(try wideSession.read(emptyToken, start: 0, end: 0).isEmpty)
    wideSession.cancel()
    try refuses(.cancelled) { _ = try wideSession.openChildren(nil) }
    wideSession.close()
    wideSession.close()
    try refuses(.cancelled) { _ = try wideSession.read(emptyToken, start: 0, end: 0) }

    phase = "symlink_refusal"
    let links = try directory("links")
    let outside = owned.appendingPathComponent("outside-owned-fixture.bin")
    try everyByte.write(to: outside)
    try fs.createSymbolicLink(at: links.appendingPathComponent("escape.bin"), withDestinationURL: outside)
    let linkSession = try selected(links)
    defer { linkSession.close() }
    try refuses(.unavailable) { _ = try census(linkSession) }
    try require(try Data(contentsOf: outside) == everyByte)

    phase = "source_file_change"
    let mutable = try directory("mutable")
    let source = mutable.appendingPathComponent("source.bin")
    try everyByte.write(to: source)
    let mutableSession = try selected(mutable)
    defer { mutableSession.close() }
    let original = try census(mutableSession)
    let sourceToken = try entry(original, "source.bin")
    try Data([42]).write(to: source, options: [])
    try refuses(.changed) { _ = try mutableSession.read(sourceToken, start: 0, end: 1) }

    phase = "directory_membership_change"
    let membership = try directory("membership")
    try Data().write(to: membership.appendingPathComponent("before.bin"))
    let membershipSession = try selected(membership)
    defer { membershipSession.close() }
    _ = try census(membershipSession)
    try Data().write(to: membership.appendingPathComponent("added.bin"))
    // Force an observable stat difference independent of host timestamp granularity.
    try fs.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_500_000_000)], ofItemAtPath: membership.path)
    try refuses(.changed) { try membershipSession.verifyDirectory(nil) }

    phase = "complete"
    print("{\"hostSessionEngine\":true,\"result\":\"passed\",\"wideFiles\":2048,\"widePages\":\(first.pages),\"largestWidePageBytes\":\(max(first.largestBytes, second.largestBytes)),\"deterministicTokens\":true,\"all256BinaryBytes\":true,\"maximumRangeBytes\":1048576,\"emptyRange\":true,\"crossHandleRefused\":true,\"cancelClosedRefused\":true,\"symlinkRefused\":true,\"fileChangeRefused\":true,\"membershipChangeRefused\":true}")
  }
}
