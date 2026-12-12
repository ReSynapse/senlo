import ExpoModulesCore
import Foundation
import UIKit
import UniformTypeIdentifiers

private final class ArchiveDirectoryReservation: @unchecked Sendable {
  let id: String
  var cancelled = false
  var picker: ArchiveDirectoryPickerRequest?
  var session: SenloArchiveDirectorySession?
  init(_ id: String) { self.id = id }
}

/** Retained independently of its view controller until actual dismissal settles.
 * Cancellation can arrive before presentation or while a delegate is returning. */
private final class ArchiveDirectoryPickerRequest: NSObject, UIDocumentPickerDelegate,
  UIAdaptivePresentationControllerDelegate, @unchecked Sendable {
  let id: String
  private let promise: Promise
  private let accept: @Sendable (URL) throws -> [String: String]
  private let finished: @Sendable () -> Void
  private let lock = NSLock()
  private let settled = DispatchGroup()
  private var cancelled = false
  private var completing = false
  private var completed = false
  @MainActor private var controller: UIDocumentPickerViewController?

  init(id: String, promise: Promise, accept: @escaping @Sendable (URL) throws -> [String: String],
    finished: @escaping @Sendable () -> Void) {
    self.id = id
    self.promise = promise
    self.accept = accept
    self.finished = finished
    settled.enter()
    super.init()
  }

  func cancel() {
    lock.lock()
    cancelled = true
    lock.unlock()
    DispatchQueue.main.async { self.complete(nil, error: nil) }
  }
  func wait() { settled.wait() }

  @MainActor func present(in presenter: UIViewController?) {
    lock.lock()
    let stopped = cancelled || completed
    lock.unlock()
    if stopped { complete(nil, error: nil); return }
    guard let presenter, presenter.presentedViewController == nil else {
      complete(nil, error: .unavailable)
      return
    }
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
    picker.allowsMultipleSelection = false
    picker.delegate = self
    picker.presentationController?.delegate = self
    controller = picker
    presenter.present(picker, animated: true)
    picker.presentationController?.delegate = self
  }

  @MainActor func documentPicker(_ picker: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    lock.lock()
    let stopped = cancelled || completing || completed
    lock.unlock()
    if stopped { complete(nil, error: nil); return }
    guard urls.count == 1, let root = urls.first else { complete(nil, error: .invalid); return }
    do { complete(try accept(root), error: nil) }
    catch let error as ArchiveDirectoryFailure { complete(nil, error: error) }
    catch { complete(nil, error: .io) }
  }

  @MainActor func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    complete(nil, error: nil)
  }
  @MainActor func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    complete(nil, error: nil)
  }

  @MainActor private func complete(_ result: [String: String]?, error: ArchiveDirectoryFailure?) {
    lock.lock()
    if completing || completed { lock.unlock(); return }
    completing = true
    lock.unlock()
    let finish: @MainActor @Sendable () -> Void = { [self] in
      lock.lock()
      let stopped = cancelled
      completed = true
      lock.unlock()
      controller = nil
      finished()
      if let error, !stopped { promise.reject(error.rawValue, error.message) }
      else { promise.resolve(stopped ? nil : result) }
      settled.leave()
    }
    if let controller, controller.presentingViewController != nil {
      controller.dismiss(animated: true, completion: finish)
    } else { finish() }
  }
}

public final class SenloArchiveDirectoryModule: Module, @unchecked Sendable {
  // Avoid Expo's shared serial AsyncFunction queue: provider IO may block while
  // unrelated modules still need auth/SQLite work and close must drain in parallel.
  private let ioQueue = DispatchQueue(label: "dev.resynapse.archive-directory.io",
    qos: .userInitiated, attributes: .concurrent)
  private let controlQueue = DispatchQueue(label: "dev.resynapse.archive-directory.control",
    qos: .userInitiated, attributes: .concurrent)
  private let registry = NSLock()
  private var reservations: [String: ArchiveDirectoryReservation] = [:]
  private var currentPicker: ArchiveDirectoryPickerRequest?
  private var destroyed = false

  public func definition() -> ModuleDefinition {
    Name("SenloArchiveDirectory")
    Constant("protocolVersion") { 1 }
    Function("begin") { () throws -> String in try self.expose { try self.begin() } }
    AsyncFunction("pickDirectoryAsync") { (id: String, promise: Promise) in
      do { try self.pick(id, promise: promise) }
      catch let error as ArchiveDirectoryFailure { promise.reject(error.rawValue, error.message) }
      catch { promise.reject(ArchiveDirectoryFailure.io.rawValue, ArchiveDirectoryFailure.io.message) }
    }.runOnQueue(controlQueue)
    AsyncFunction("openChildrenAsync") { (handle: String, token: String?) throws -> [String: Any] in
      try self.expose { try self.session(handle).openChildren(token) }
    }.runOnQueue(ioQueue)
    AsyncFunction("nextChildrenAsync") { (handle: String, cursor: String) throws -> [String: Any] in
      try self.expose { try self.session(handle).nextChildren(cursor) }
    }.runOnQueue(ioQueue)
    AsyncFunction("closeChildrenAsync") { (handle: String, cursor: String) in
      try self.expose { try self.session(handle).closeChildren(cursor) }
    }.runOnQueue(ioQueue)
    AsyncFunction("verifyDirectoryAsync") { (handle: String, token: String?) in
      try self.expose { try self.session(handle).verifyDirectory(token) }
    }.runOnQueue(ioQueue)
    AsyncFunction("readAsync") { (handle: String, token: String, start: Double, end: Double) throws -> Data in
      try self.expose { try self.session(handle).read(token, start: start, end: end) }
    }.runOnQueue(ioQueue)
    Function("cancel") { (handle: String) in self.cancel(handle) }
    AsyncFunction("closeAsync") { (handle: String) in self.close(handle) }.runOnQueue(controlQueue)
    OnAppEntersBackground { self.shutdown(permanent: false) }
    OnDestroy { self.shutdown(permanent: true) }
  }

  private func expose<T>(_ operation: () throws -> T) throws -> T {
    do { return try operation() }
    catch let error as ArchiveDirectoryFailure {
      throw Exception(name: error.rawValue, description: error.message, code: error.rawValue)
    } catch {
      throw Exception(name: ArchiveDirectoryFailure.io.rawValue,
        description: ArchiveDirectoryFailure.io.message, code: ArchiveDirectoryFailure.io.rawValue)
    }
  }

  private func begin() throws -> String {
    registry.lock()
    defer { registry.unlock() }
    guard !destroyed else { throw ArchiveDirectoryFailure.cancelled }
    guard reservations.count < 4 else { throw ArchiveDirectoryFailure.busy }
    let id = UUID().uuidString.lowercased()
    reservations[id] = ArchiveDirectoryReservation(id)
    return id
  }

  private func pick(_ id: String, promise: Promise) throws {
    registry.lock()
    guard let record = reservations[id], !record.cancelled, !destroyed else {
      registry.unlock()
      promise.resolve(nil as String?)
      return
    }
    guard currentPicker == nil, record.picker == nil, record.session == nil else {
      registry.unlock()
      throw ArchiveDirectoryFailure.busy
    }
    let request = ArchiveDirectoryPickerRequest(id: id, promise: promise,
      accept: { [weak self] url in
        guard let self else { throw ArchiveDirectoryFailure.cancelled }
        return try self.accept(id, root: url)
      }, finished: { [weak self] in self?.finishPicker(id) })
    record.picker = request
    currentPicker = request
    registry.unlock()
    DispatchQueue.main.async {
      request.present(in: self.appContext?.utilities?.currentViewController())
    }
  }

  private func accept(_ id: String, root: URL) throws -> [String: String] {
    registry.lock()
    let admitted = reservations[id].map { !$0.cancelled && $0.session == nil } ?? false
    registry.unlock()
    guard admitted else { throw ArchiveDirectoryFailure.cancelled }
    let selected = try SenloArchiveDirectorySession(handle: id, root: root)
    registry.lock()
    guard let record = reservations[id], !record.cancelled, record.session == nil, !destroyed else {
      registry.unlock()
      selected.close()
      throw ArchiveDirectoryFailure.cancelled
    }
    record.session = selected
    registry.unlock()
    return ["handle": id, "name": selected.name]
  }

  private func finishPicker(_ id: String) {
    registry.lock()
    if currentPicker?.id == id { currentPicker = nil }
    if let record = reservations[id] {
      record.picker = nil
      // User cancellation has no selection to close. Successful roots stay
      // leased until the explicit close, including cancellation during dismissal.
      if record.session == nil { reservations.removeValue(forKey: id) }
    }
    registry.unlock()
  }

  private func session(_ id: String) throws -> SenloArchiveDirectorySession {
    registry.lock()
    let selected = reservations[id].flatMap { $0.cancelled ? nil : $0.session }
    registry.unlock()
    guard let selected else { throw ArchiveDirectoryFailure.cancelled }
    return selected
  }

  private func cancel(_ id: String) {
    registry.lock()
    guard let record = reservations[id] else { registry.unlock(); return }
    record.cancelled = true
    let selected = record.session
    let picker = record.picker
    if selected == nil && picker == nil { reservations.removeValue(forKey: id) }
    registry.unlock()
    selected?.cancel()
    picker?.cancel()
  }

  private func close(_ id: String) {
    cancel(id)
    registry.lock()
    let picking = reservations[id]?.picker
    registry.unlock()
    picking?.wait()
    registry.lock()
    let record = reservations[id]
    registry.unlock()
    // Leave the record discoverable until every concurrent closer can await
    // the same actual native IO/scope drain; absence must mean fully closed.
    record?.session?.close()
    registry.lock()
    if let record, reservations[id] === record { reservations.removeValue(forKey: id) }
    registry.unlock()
  }

  private func shutdown(permanent: Bool) {
    registry.lock()
    if permanent { destroyed = true }
    let handles = Array(reservations.keys) // At most four live roots, not files.
    registry.unlock()
    for id in handles { cancel(id) }
    DispatchQueue.global(qos: .utility).async { for id in handles { self.close(id) } }
  }
}
