package expo.modules.senloarchivedirectory

import android.app.Activity
import android.content.Intent
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.UUID

private const val PICK_DIRECTORY = 29571
private const val MAX_HANDLES = 4

private class PendingPick(val id: String) {
  var promise: Promise? = null
  val finished = CompletableFuture<Unit>()
  val cancellation = CancellationSignal()
  @Volatile var cancelled = false
  @Volatile var returned = false
  var started = false
  var cancellationQueued = false
}

/** No original URI, permission or byte payload is accepted from JavaScript.
 * cancel() fences synchronously; the separate interrupt pool can reach provider
 * cancellation while an IO worker is blocked. There is one active operation per
 * session, four sessions total and only one outstanding Android picker. */
class SenloArchiveDirectoryModule : Module() {
  private val lock = Any()
  private val main = Handler(Looper.getMainLooper())
  private val io = Executors.newFixedThreadPool(MAX_HANDLES)
  private val interrupts = Executors.newFixedThreadPool(MAX_HANDLES)
  private val sessions = HashMap<String, DirectorySession>()
  private val reservations = HashMap<String, PendingPick>()
  private var pending: PendingPick? = null
  private var destroyed = false

  override fun definition() = ModuleDefinition {
    Name("SenloArchiveDirectory")
    Constant("protocolVersion") { 1 }

    // Synchronous registration closes the cancel-before-async-admission race
    // without retaining lifetime UUID tombstones or trusting a caller's UUID.
    Function("begin") {
      synchronized(lock) {
        if (destroyed) fail("UNAVAILABLE")
        if (sessions.size + reservations.size >= MAX_HANDLES) fail("BUSY")
        val id = UUID.randomUUID().toString()
        if (sessions.containsKey(id) || reservations.containsKey(id)) fail("IO")
        reservations[id] = PendingPick(id)
        id
      }
    }

    AsyncFunction("pickDirectoryAsync") { requestId: String, promise: Promise ->
      pick(requestId, promise)
    }
    AsyncFunction("openChildrenAsync") { handle: String, directory: String?, promise: Promise ->
      run(handle, promise) { session, signal -> session.open(directory, signal) }
    }
    AsyncFunction("nextChildrenAsync") { handle: String, cursor: String, promise: Promise ->
      run(handle, promise) { session, signal -> session.next(cursor, signal) }
    }
    AsyncFunction("closeChildrenAsync") { handle: String, cursor: String, promise: Promise ->
      run(handle, promise) { session, _ -> session.closeChildren(cursor); null }
    }
    AsyncFunction("verifyDirectoryAsync") { handle: String, directory: String?, promise: Promise ->
      run(handle, promise) { session, signal -> session.verify(directory, signal); null }
    }
    AsyncFunction("readAsync") { handle: String, token: String, start: Double, end: Double, promise: Promise ->
      run(handle, promise) { session, signal -> session.read(token, start, end, signal) }
    }
    Function("cancel") { handle: String -> cancel(handle); Unit }
    AsyncFunction("closeAsync") { handle: String, promise: Promise ->
      if (!validId(handle)) reject(promise, DirectoryFailure("INVALID"))
      else {
        val waiting = cancel(handle)
        if (waiting == null) promise.resolve()
        else waiting.whenComplete { _, failure ->
          if (failure == null) promise.resolve() else reject(promise, DirectoryFailure("IO"))
        }
      }
    }
    OnActivityResult { _, (requestCode, resultCode, intent) ->
      if (requestCode == PICK_DIRECTORY) picked(resultCode, intent)
    }
    OnDestroy {
      val handles = synchronized(lock) {
        destroyed = true
        (sessions.keys + reservations.keys).distinct()
      }
      val closing = handles.mapNotNull { cancel(it) }
      // Existing queued work, cancellation and picker callbacks still drain.
      // Do not interrupt executor threads and falsely report closed native IO.
      CompletableFuture.allOf(*closing.toTypedArray()).whenComplete { _, _ ->
        io.shutdown()
        interrupts.shutdown()
      }
    }
  }

  private fun reject(promise: Promise, failure: DirectoryFailure) {
    // Never attach a provider exception: its message/cause may contain private
    // URIs, paths or provider payloads and Expo decorates causes for JS errors.
    promise.reject(failure.code, failure.message, null)
  }

  private fun normalized(error: Exception): DirectoryFailure = when (error) {
    is DirectoryFailure -> error
    is android.os.OperationCanceledException -> DirectoryFailure("CANCELLED")
    is SecurityException -> DirectoryFailure("UNAVAILABLE")
    is UnsupportedOperationException -> DirectoryFailure("UNAVAILABLE")
    is android.system.ErrnoException -> DirectoryFailure("UNAVAILABLE")
    else -> DirectoryFailure("IO")
  }

  private fun pick(id: String, promise: Promise) {
    if (!validId(id)) { reject(promise, DirectoryFailure("INVALID")); return }
    val request: PendingPick
    synchronized(lock) {
      if (destroyed) { reject(promise, DirectoryFailure("UNAVAILABLE")); return }
      val reserved = reservations[id]
      if (reserved == null || reserved.cancelled) { reject(promise, DirectoryFailure("CANCELLED")); return }
      if (reserved.started || pending != null) { reject(promise, DirectoryFailure("BUSY")); return }
      request = reserved
      request.promise = promise
      request.started = true
      pending = request
    }
    main.post {
      if (request.cancelled) { completePick(request, null, null); return@post }
      try {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
          // No persistable or write grant is requested or acquired.
          putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false)
        }
        appContext.throwingActivity.startActivityForResult(intent, PICK_DIRECTORY)
      } catch (_: Exception) {
        completePick(request, null, DirectoryFailure("UNAVAILABLE"))
      }
    }
  }

  private fun picked(result: Int, intent: Intent?) {
    val request = synchronized(lock) {
      val value = pending ?: return
      if (value.returned) return
      value.returned = true
      value
    }
    if (request.cancelled || result == Activity.RESULT_CANCELED) {
      completePick(request, null, null)
      return
    }
    val uri = intent?.data
    if (result != Activity.RESULT_OK || uri == null || intent.clipData != null ||
      intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) {
      completePick(request, null, DirectoryFailure("UNAVAILABLE"))
      return
    }
    try {
      io.execute {
        var admitted: DirectorySession? = null
        try {
          if (request.cancelled) { completePick(request, null, null); return@execute }
          val resolver = appContext.reactContext?.contentResolver ?: fail("UNAVAILABLE")
          val session = DirectorySession.create(request.id, resolver, uri, request.cancellation)
          synchronized(lock) {
            if (!request.cancelled && !destroyed && pending === request) {
              reservations.remove(request.id)
              sessions[request.id] = session
              admitted = session
            }
          }
          if (admitted == null) {
            interrupt(session)
            session.finished.whenComplete { _, error ->
              completePick(request, null, if (error == null) null else DirectoryFailure("IO"))
            }
          } else {
            session.finished.whenComplete { _, error -> synchronized(lock) {
              if (error == null && sessions[request.id] === session) sessions.remove(request.id)
            } }
            completePick(request, mapOf("handle" to request.id, "name" to session.displayName()), null)
          }
        } catch (error: Exception) {
          if (admitted != null) interrupt(admitted!!)
          completePick(request, null, if (request.cancelled) null else normalized(error))
        }
      }
    } catch (_: Exception) { completePick(request, null, DirectoryFailure("UNAVAILABLE")) }
  }

  private fun completePick(request: PendingPick, receipt: Map<String, String>?, failure: DirectoryFailure?) {
    val owns = synchronized(lock) {
      if (pending !== request) false else {
        pending = null
        if (reservations[request.id] === request) reservations.remove(request.id)
        true
      }
    }
    if (!owns) return
    val promise = request.promise
    if (promise != null) {
      if (failure == null) promise.resolve(if (request.cancelled) null else receipt)
      else reject(promise, failure)
    }
    request.finished.complete(Unit)
  }

  private fun interrupt(session: DirectorySession) {
    if (session.fence()) {
      // Capacity is four and each session submits this task once. A provider
      // that never settles retains its slot rather than evicting a peer.
      interrupts.execute { session.interrupt() }
    }
  }

  private fun cancel(id: String): CompletableFuture<Void>? {
    if (!validId(id)) return null
    val session: DirectorySession?
    val picker: PendingPick?
    val interruptPicker: Boolean
    synchronized(lock) {
      session = sessions[id]
      picker = reservations[id] ?: pending?.takeIf { it.id == id }
      picker?.cancelled = true
      if (picker != null && !picker.started) {
        reservations.remove(id)
        picker.finished.complete(Unit)
      }
      interruptPicker = picker != null && !picker.cancellationQueued
      if (interruptPicker) picker!!.cancellationQueued = true
    }
    session?.let { interrupt(it) }
    picker?.takeIf { interruptPicker && it.started }?.let { request ->
      interrupts.execute { request.cancellation.cancel() }
      main.post {
        try { appContext.currentActivity?.finishActivity(PICK_DIRECTORY) } catch (_: Exception) { /* Await the real callback. */ }
      }
    }
    val waiting = listOfNotNull(session?.finished, picker?.finished)
    return if (waiting.isEmpty()) null else CompletableFuture.allOf(*waiting.toTypedArray())
  }

  private fun run(handle: String, promise: Promise, action: (DirectorySession, CancellationSignal) -> Any?) {
    if (!validId(handle)) { reject(promise, DirectoryFailure("INVALID")); return }
    val session = synchronized(lock) { sessions[handle] }
    if (session == null) { reject(promise, DirectoryFailure("CANCELLED")); return }
    val signal = try { session.begin() } catch (error: Exception) { reject(promise, normalized(error)); return }
    try {
      io.execute {
        var result: Any? = null
        var failure: DirectoryFailure? = null
        try {
          result = action(session, signal)
          session.current()
        } catch (error: Exception) {
          failure = if (session.isCancelled()) DirectoryFailure("CANCELLED") else normalized(error)
          // Page delivery is advancing, not idempotent. Any genuine operation
          // failure terminalizes the handle; disposal/reselection is required.
          if (failure.reason != "BUSY") interrupt(session)
        } finally { session.end() }
        if (failure != null) reject(promise, failure)
        else try { session.deliver { promise.resolve(result) } }
        catch (error: Exception) { reject(promise, normalized(error)) }
      }
    } catch (_: Exception) {
      interrupt(session)
      session.end()
      reject(promise, DirectoryFailure("UNAVAILABLE"))
    }
  }
}
