import Foundation
import CryptoKit
import Darwin

internal enum ArchiveDirectoryFailure: String, Error, Sendable {
  case cancelled = "ERR_SOURCE_DIRECTORY_CANCELLED"
  case invalid = "ERR_SOURCE_DIRECTORY_INVALID"
  case busy = "ERR_SOURCE_DIRECTORY_BUSY"
  case unavailable = "ERR_SOURCE_DIRECTORY_UNAVAILABLE"
  case changed = "ERR_SOURCE_DIRECTORY_CHANGED"
  case limit = "ERR_SOURCE_DIRECTORY_LIMIT"
  case io = "ERR_SOURCE_DIRECTORY_IO"

  var message: String {
    switch self {
    case .cancelled: return "Directory selection was stopped. Select and review it again."
    case .invalid: return "The directory request is invalid. Select the complete export again."
    case .busy: return "Finish the current directory operation first."
    case .unavailable: return "This provider cannot supply complete, seekable files with known metadata. Select a supported export folder."
    case .changed: return "The selected directory changed or became unavailable. Select and review the complete export again."
    case .limit: return "The selected directory exceeds a supported path, count or page bound. No partial selection was accepted."
    case .io: return "Directory access failed. Select and review the complete export again."
    }
  }
}

internal struct ArchiveDirectoryStat: Equatable, Sendable {
  let device: Int64
  let inode: UInt64
  let size: Int64
  let modifiedSeconds: Int64
  let modifiedNanos: Int64
  let changedSeconds: Int64
  let changedNanos: Int64
  let mode: UInt32

  var kind: String { mode & UInt32(S_IFMT) == UInt32(S_IFDIR) ? "directory" : "file" }
  var milliseconds: Int64 { modifiedSeconds * 1000 + modifiedNanos / 1_000_000 }

  static func read(_ fd: Int32) throws -> ArchiveDirectoryStat {
    var value = stat()
    guard fstat(fd, &value) == 0 else { throw ArchiveDirectoryFailure.changed }
    let type = value.st_mode & mode_t(S_IFMT)
    guard type == mode_t(S_IFDIR) || type == mode_t(S_IFREG) else {
      throw ArchiveDirectoryFailure.unavailable
    }
    let seconds = Int64(value.st_mtimespec.tv_sec)
    let nanos = Int64(value.st_mtimespec.tv_nsec)
    guard value.st_size >= 0, value.st_size <= 8 * 1024 * 1024 * 1024 * 1024,
      seconds >= -9_007_199_254_740, seconds <= 9_007_199_254_740,
      nanos >= 0, nanos < 1_000_000_000 else { throw ArchiveDirectoryFailure.limit }
    let result = ArchiveDirectoryStat(
      device: Int64(value.st_dev), inode: UInt64(value.st_ino), size: Int64(value.st_size),
      modifiedSeconds: seconds, modifiedNanos: nanos,
      changedSeconds: Int64(value.st_ctimespec.tv_sec), changedNanos: Int64(value.st_ctimespec.tv_nsec),
      mode: UInt32(value.st_mode)
    )
    guard result.milliseconds >= -9_007_199_254_740_991,
      result.milliseconds <= 9_007_199_254_740_991 else { throw ArchiveDirectoryFailure.limit }
    return result
  }
}

private extension Data {
  mutating func archiveAppend<T: FixedWidthInteger>(_ value: T) {
    var little = value.littleEndian
    Swift.withUnsafeBytes(of: &little) { append(contentsOf: $0) }
  }
}

private struct ArchiveTokenReader {
  let bytes: Data
  var offset = 0
  mutating func unsigned<T: FixedWidthInteger & UnsignedInteger>(_ type: T.Type) throws -> T {
    guard offset <= bytes.count - MemoryLayout<T>.size else { throw ArchiveDirectoryFailure.invalid }
    var value: T = 0
    for index in 0..<MemoryLayout<T>.size { value |= T(bytes[offset + index]) << (index * 8) }
    offset += MemoryLayout<T>.size
    return value
  }
  mutating func signed() throws -> Int64 { Int64(bitPattern: try unsigned(UInt64.self)) }
}

private struct ArchiveDirectoryLocator {
  let path: String
  let stat: ArchiveDirectoryStat
}

private final class ArchiveDirectoryCursor {
  let id = UUID().uuidString.lowercased()
  let path: String
  let expected: ArchiveDirectoryStat
  let stream: UnsafeMutablePointer<DIR>
  var pending: [String: Any]?
  var ended = false
  var files = 0
  var directories = 0

  init(path: String, expected: ArchiveDirectoryStat, stream: UnsafeMutablePointer<DIR>) {
    self.path = path
    self.expected = expected
    self.stream = stream
  }
}

/** A selected root and one cursor, never a file/URL map. Synchronous logical
 * cancellation is independent of the Expo IO queue; close drains before scope
 * release. All filesystem payload is borrowed and never changed/deleted. */
internal final class SenloArchiveDirectorySession: @unchecked Sendable {
  let handle: String
  let name: String
  private let root: URL
  private let scoped: Bool
  private let key = SymmetricKey(size: .bits256)
  private let condition = NSCondition()
  private var rootFD: Int32
  private let rootStat: ArchiveDirectoryStat
  private var cursor: ArchiveDirectoryCursor?
  private var coordinator: NSFileCoordinator?
  private var active = false
  private var cancelled = false
  private var closed = false
  private var releasing = false

  init(handle: String, root: URL) throws {
    guard root.isFileURL else { throw ArchiveDirectoryFailure.unavailable }
    self.handle = handle
    self.root = root.standardizedFileURL
    let selectedName = root.lastPathComponent
    guard selectedName.utf16.count <= 65_536 else { throw ArchiveDirectoryFailure.limit }
    self.name = selectedName.isEmpty ? "Selected directory" : selectedName
    let access = root.startAccessingSecurityScopedResource()
    self.scoped = access
    // A selected sandbox-local URL may not require a security scope; the OS
    // still enforces read access. Only the actual picker URL is accepted here.
    let fd = root.path.withCString { Darwin.open($0, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK) }
    guard fd >= 0 else {
      if access { root.stopAccessingSecurityScopedResource() }
      throw ArchiveDirectoryFailure.unavailable
    }
    do {
      let observed = try ArchiveDirectoryStat.read(fd)
      guard observed.kind == "directory" else { throw ArchiveDirectoryFailure.unavailable }
      self.rootStat = observed
      self.rootFD = fd
    } catch {
      Darwin.close(fd)
      if access { root.stopAccessingSecurityScopedResource() }
      throw error
    }
  }

  private func current() throws {
    condition.lock()
    let valid = !cancelled && !closed
    condition.unlock()
    if !valid { throw ArchiveDirectoryFailure.cancelled }
  }

  func cancel() {
    condition.lock()
    cancelled = true
    let coordinating = coordinator
    condition.unlock()
    coordinating?.cancel()
  }

  func close() {
    cancel()
    condition.lock()
    while active || releasing { condition.wait() }
    if closed { condition.unlock(); return }
    releasing = true
    let ownedCursor = cursor
    cursor = nil
    let fd = rootFD
    rootFD = -1
    condition.unlock()
    if let ownedCursor { closedir(ownedCursor.stream) }
    if fd >= 0 { Darwin.close(fd) }
    if scoped { root.stopAccessingSecurityScopedResource() }
    condition.lock()
    closed = true
    releasing = false
    condition.broadcast()
    condition.unlock()
  }

  private func perform<T>(_ operation: () throws -> T) throws -> T {
    condition.lock()
    if cancelled || closed { condition.unlock(); throw ArchiveDirectoryFailure.cancelled }
    if active { condition.unlock(); throw ArchiveDirectoryFailure.busy }
    active = true
    condition.unlock()
    defer {
      condition.lock()
      active = false
      condition.broadcast()
      condition.unlock()
    }
    do {
      try current()
      guard try ArchiveDirectoryStat.read(rootFD) == rootStat else { throw ArchiveDirectoryFailure.changed }
      let result = try operation()
      try current()
      guard try ArchiveDirectoryStat.read(rootFD) == rootStat else { throw ArchiveDirectoryFailure.changed }
      return result
    } catch {
      // A failed/ambiguous page is terminal. No next call may skip consumed rows.
      cancel()
      if let owned = cursor { closedir(owned.stream); cursor = nil }
      throw error
    }
  }

  private func components(_ path: String, rootAllowed: Bool = false) throws -> [String] {
    if path.isEmpty && rootAllowed { return [] }
    guard !path.isEmpty, path.utf16.count <= 65_536, !path.hasPrefix("/"),
      !path.contains("\\"), !path.contains("\0") else { throw ArchiveDirectoryFailure.invalid }
    let first = Array(path.utf8.prefix(2))
    if first.count == 2 && first[1] == 58 && ((65...90).contains(first[0]) || (97...122).contains(first[0])) {
      throw ArchiveDirectoryFailure.invalid
    }
    let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard parts.count <= (65_536 + 1) / 2,
      parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw ArchiveDirectoryFailure.invalid }
    return parts
  }

  private func openRelative(_ path: String) throws -> Int32 {
    let parts = try components(path, rootAllowed: true)
    // dup shares the directory offset with rootFD. Each census needs its own
    // open-file description so a completed root cursor cannot exhaust the next.
    var fd = openat(rootFD, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    guard fd >= 0 else { throw ArchiveDirectoryFailure.io }
    do {
      for (index, part) in parts.enumerated() {
        try current()
        let isParent = index < parts.count - 1
        let next = part.withCString {
          openat(fd, $0, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | (isParent ? O_DIRECTORY : 0))
        }
        guard next >= 0 else { throw ArchiveDirectoryFailure.changed }
        Darwin.close(fd)
        fd = next
      }
      return fd
    } catch { Darwin.close(fd); throw error }
  }

  private func encoded(_ path: String, _ value: ArchiveDirectoryStat) throws -> String {
    let units = Array(path.utf16)
    guard units.count <= 65_536 else { throw ArchiveDirectoryFailure.limit }
    var body = Data([1, value.kind == "directory" ? 0 : 1])
    body.archiveAppend(UInt32(units.count))
    for unit in units { body.archiveAppend(unit) }
    body.archiveAppend(value.device)
    body.archiveAppend(value.inode)
    body.archiveAppend(value.size)
    body.archiveAppend(value.modifiedSeconds)
    body.archiveAppend(value.modifiedNanos)
    body.archiveAppend(value.changedSeconds)
    body.archiveAppend(value.changedNanos)
    body.archiveAppend(value.mode)
    body.append(contentsOf: HMAC<SHA256>.authenticationCode(for: body, using: key))
    let result = body.base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    guard result.utf8.count <= 256 * 1024 else { throw ArchiveDirectoryFailure.limit }
    return result
  }

  private func locator(_ token: String?, directory: Bool) throws -> ArchiveDirectoryLocator {
    guard let token else {
      guard directory else { throw ArchiveDirectoryFailure.invalid }
      return ArchiveDirectoryLocator(path: "", stat: rootStat)
    }
    guard !token.isEmpty, token.utf8.count <= 256 * 1024,
      token.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }) else {
      throw ArchiveDirectoryFailure.invalid
    }
    let base = token.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    guard let all = Data(base64Encoded: base + String(repeating: "=", count: (4 - base.count % 4) % 4)), all.count >= 98 else {
      throw ArchiveDirectoryFailure.invalid
    }
    let body = Data(all.dropLast(32)), mac = Data(all.suffix(32))
    guard HMAC<SHA256>.isValidAuthenticationCode(mac, authenticating: body, using: key) else {
      throw ArchiveDirectoryFailure.invalid
    }
    var reader = ArchiveTokenReader(bytes: body)
    guard try reader.unsigned(UInt8.self) == 1 else { throw ArchiveDirectoryFailure.invalid }
    let kind = try reader.unsigned(UInt8.self)
    guard kind == (directory ? 0 : 1) else { throw ArchiveDirectoryFailure.invalid }
    let length = Int(try reader.unsigned(UInt32.self))
    guard length > 0, length <= 65_536, length <= (body.count - reader.offset) / 2 else { throw ArchiveDirectoryFailure.invalid }
    var units = [UInt16]()
    units.reserveCapacity(length)
    for _ in 0..<length { units.append(try reader.unsigned(UInt16.self)) }
    let path = String(decoding: units, as: UTF16.self)
    guard Array(path.utf16) == units else { throw ArchiveDirectoryFailure.invalid }
    _ = try components(path)
    let value = ArchiveDirectoryStat(
      device: try reader.signed(), inode: try reader.unsigned(UInt64.self), size: try reader.signed(),
      modifiedSeconds: try reader.signed(), modifiedNanos: try reader.signed(),
      changedSeconds: try reader.signed(), changedNanos: try reader.signed(),
      mode: try reader.unsigned(UInt32.self)
    )
    guard reader.offset == body.count, value.kind == (directory ? "directory" : "file"),
      try encoded(path, value) == token else { throw ArchiveDirectoryFailure.invalid }
    return ArchiveDirectoryLocator(path: path, stat: value)
  }

  private func identity(_ value: ArchiveDirectoryStat) -> String {
    var bytes = Data()
    bytes.archiveAppend(value.device)
    bytes.archiveAppend(value.inode)
    return HMAC<SHA256>.authenticationCode(for: bytes, using: key).map { String(format: "%02x", $0) }.joined()
  }

  private func coordinated<T>(_ path: String, _ body: (Int32) throws -> T) throws -> T {
    try current()
    let parts = try components(path, rootAllowed: true)
    var url = root
    for part in parts { url.appendPathComponent(part) }
    let access = NSFileCoordinator(filePresenter: nil)
    condition.lock()
    coordinator = access
    condition.unlock()
    defer {
      condition.lock()
      coordinator = nil
      condition.unlock()
    }
    var coordinationError: NSError?
    var result: Result<T, Error>?
    access.coordinate(readingItemAt: url, options: .withoutChanges, error: &coordinationError) { coordinatedURL in
      do {
        try self.current()
        guard coordinatedURL.isFileURL,
          coordinatedURL.standardizedFileURL.path.utf16.elementsEqual(url.standardizedFileURL.path.utf16) else {
          throw ArchiveDirectoryFailure.unavailable
        }
        let fd = try self.openRelative(path)
        defer { Darwin.close(fd) }
        result = .success(try body(fd))
      } catch { result = .failure(error) }
    }
    try current()
    guard coordinationError == nil, let result else { throw ArchiveDirectoryFailure.unavailable }
    return try result.get()
  }

  func openChildren(_ token: String?) throws -> [String: Any] {
    try perform {
      guard cursor == nil else { throw ArchiveDirectoryFailure.busy }
      let value = try locator(token, directory: true)
      return try coordinated(value.path) { fd in
        guard try ArchiveDirectoryStat.read(fd) == value.stat else { throw ArchiveDirectoryFailure.changed }
        let owned = dup(fd)
        guard owned >= 0 else { throw ArchiveDirectoryFailure.io }
        guard let stream = fdopendir(owned) else { Darwin.close(owned); throw ArchiveDirectoryFailure.unavailable }
        let opened = ArchiveDirectoryCursor(path: value.path, expected: value.stat, stream: stream)
        cursor = opened
        guard try ArchiveDirectoryStat.read(fd) == value.stat else { throw ArchiveDirectoryFailure.changed }
        return ["cursor": opened.id, "identity": identity(value.stat)]
      }
    }
  }

  private func nextEntry(_ opened: ArchiveDirectoryCursor) throws -> [String: Any]? {
    while true {
      try current()
      errno = 0
      guard let raw = readdir(opened.stream) else {
        guard errno == 0 else { throw ArchiveDirectoryFailure.io }
        return nil
      }
      let length = Int(raw.pointee.d_namlen)
      guard length > 0 else { throw ArchiveDirectoryFailure.unavailable }
      let name = withUnsafePointer(to: &raw.pointee.d_name) {
        $0.withMemoryRebound(to: CChar.self, capacity: length + 1) { String(validatingCString: $0) }
      }
      guard let name else { throw ArchiveDirectoryFailure.unavailable }
      if name == "." || name == ".." { continue }
      guard !name.contains("/"), !name.contains("\\"), !name.contains("\0") else { throw ArchiveDirectoryFailure.invalid }
      let path = opened.path.isEmpty ? name : opened.path + "/" + name
      _ = try components(path)
      let fd = name.withCString { openat(dirfd(opened.stream), $0, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK) }
      guard fd >= 0 else { throw ArchiveDirectoryFailure.unavailable }
      defer { Darwin.close(fd) }
      let before = try ArchiveDirectoryStat.read(fd)
      if before.kind == "file" {
        guard lseek(fd, 0, SEEK_CUR) >= 0 else { throw ArchiveDirectoryFailure.unavailable }
        opened.files += 1
        guard opened.files <= 4_000_000 else { throw ArchiveDirectoryFailure.limit }
      } else {
        opened.directories += 1
        guard opened.directories <= 4_000_000 else { throw ArchiveDirectoryFailure.limit }
      }
      let token = try encoded(path, before)
      guard try ArchiveDirectoryStat.read(fd) == before else { throw ArchiveDirectoryFailure.changed }
      return [
        "kind": before.kind, "path": path, "token": token,
        "size": before.kind == "file" ? (before.size as Any) : NSNull(),
        "lastModified": before.kind == "file" ? (before.milliseconds as Any) : NSNull()
      ]
    }
  }

  private func entryBytes(_ entry: [String: Any]) throws -> Int {
    guard let kind = entry["kind"] as? String, let path = entry["path"] as? String,
      let token = entry["token"] as? String else { throw ArchiveDirectoryFailure.invalid }
    // Exactly the shared encodeArchiveMetadata five-field object weight.
    return 121 + 2 * (kind.utf16.count + path.utf16.count + token.utf16.count)
      - (entry["size"] is NSNull ? 8 : 0) - (entry["lastModified"] is NSNull ? 8 : 0)
  }

  func nextChildren(_ id: String) throws -> [String: Any] {
    try perform {
      guard let opened = cursor, opened.id == id else { throw ArchiveDirectoryFailure.invalid }
      return try coordinated(opened.path) { fd in
        guard try ArchiveDirectoryStat.read(fd) == opened.expected,
          try ArchiveDirectoryStat.read(dirfd(opened.stream)) == opened.expected else { throw ArchiveDirectoryFailure.changed }
        var entries = [[String: Any]](), bytes = 43
        while entries.count < 32 && !opened.ended {
          let item = try opened.pending ?? nextEntry(opened)
          opened.pending = nil
          guard let item else { opened.ended = true; break }
          let size = try entryBytes(item)
          guard size <= 512 * 1024 else { throw ArchiveDirectoryFailure.limit }
          if bytes + size > 1024 * 1024 { opened.pending = item; break }
          entries.append(item)
          bytes += size
        }
        guard try ArchiveDirectoryStat.read(fd) == opened.expected,
          try ArchiveDirectoryStat.read(dirfd(opened.stream)) == opened.expected else { throw ArchiveDirectoryFailure.changed }
        return ["entries": entries, "done": opened.ended]
      }
    }
  }

  func closeChildren(_ id: String) throws {
    try perform {
      guard let opened = cursor, opened.id == id else { throw ArchiveDirectoryFailure.invalid }
      guard opened.ended, opened.pending == nil else { throw ArchiveDirectoryFailure.invalid }
      try coordinated(opened.path) { fd in
        guard try ArchiveDirectoryStat.read(fd) == opened.expected,
          try ArchiveDirectoryStat.read(dirfd(opened.stream)) == opened.expected else { throw ArchiveDirectoryFailure.changed }
      }
      closedir(opened.stream)
      cursor = nil
    }
  }

  func verifyDirectory(_ token: String?) throws {
    try perform {
      guard cursor == nil else { throw ArchiveDirectoryFailure.busy }
      let value = try locator(token, directory: true)
      try coordinated(value.path) { fd in
        guard try ArchiveDirectoryStat.read(fd) == value.stat else { throw ArchiveDirectoryFailure.changed }
      }
    }
  }

  func read(_ token: String, start: Double, end: Double) throws -> Data {
    try perform {
      guard cursor == nil else { throw ArchiveDirectoryFailure.busy }
      guard start.isFinite, end.isFinite, start.rounded(.towardZero) == start,
        end.rounded(.towardZero) == end, start >= 0, end >= start,
        end - start <= 1024 * 1024, end <= 9_007_199_254_740_991 else { throw ArchiveDirectoryFailure.invalid }
      let value = try locator(token, directory: false)
      guard end <= Double(value.stat.size) else { throw ArchiveDirectoryFailure.invalid }
      return try coordinated(value.path) { fd in
        guard try ArchiveDirectoryStat.read(fd) == value.stat else { throw ArchiveDirectoryFailure.changed }
        guard lseek(fd, off_t(start), SEEK_SET) == off_t(start) else { throw ArchiveDirectoryFailure.unavailable }
        var output = Data(count: Int(end - start))
        try output.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
          var offset = 0
          while offset < buffer.count {
            try current()
            let count = Darwin.read(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { throw ArchiveDirectoryFailure.changed }
            offset += count
          }
        }
        guard try ArchiveDirectoryStat.read(fd) == value.stat else { throw ArchiveDirectoryFailure.changed }
        return output
      }
    }
  }
}
