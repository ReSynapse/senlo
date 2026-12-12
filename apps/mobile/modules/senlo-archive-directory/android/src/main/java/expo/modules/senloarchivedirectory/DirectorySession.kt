package expo.modules.senloarchivedirectory

import android.content.ContentResolver
import android.database.ContentObserver
import android.database.Cursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal const val READ_BYTES = 1024 * 1024
private const val PAGE_ENTRIES = 32
private const val PAGE_BYTES = 1024 * 1024
private const val ENTRY_BYTES = 512 * 1024
private const val TOKEN_BYTES = 256 * 1024
private const val MAX_PATH_UNITS = 65536
private const val MAX_DEPTH = (MAX_PATH_UNITS + 1) / 2
private const val MAX_ITEMS = 4_000_000L
private const val MAX_BYTES = 8L * 1024 * 1024 * 1024 * 1024
private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
private const val B64 = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING

internal class DirectoryFailure(val reason: String) : CodedException(
  "ERR_SOURCE_DIRECTORY_$reason",
  when (reason) {
    "CANCELLED" -> "Directory selection was stopped. Select and review it again."
    "BUSY" -> "Finish the current directory operation first."
    "CHANGED" -> "The selected export changed. Select and review the complete export again."
    "LIMIT" -> "The complete directory exceeds a supported archive bound. No partial selection was admitted."
    "UNAVAILABLE" -> "This document provider cannot supply a complete, seekable export with verified metadata."
    "INVALID" -> "The directory request or private locator is invalid."
    else -> "The complete directory could not be read. Keep its original files and select it again."
  },
  null,
)

internal fun fail(reason: String): Nothing = throw DirectoryFailure(reason)
internal fun validId(value: String): Boolean = try {
  UUID.fromString(value).toString() == value
} catch (_: Exception) { false }

private fun safeString(value: String, max: Int = MAX_PATH_UNITS): String {
  if (value.length > max || value.indexOf('\u0000') >= 0) fail("LIMIT")
  var index = 0
  while (index < value.length) {
    val char = value[index++]
    if (Character.isHighSurrogate(char)) {
      if (index >= value.length || !Character.isLowSurrogate(value[index++])) fail("UNAVAILABLE")
    } else if (Character.isLowSurrogate(char)) fail("UNAVAILABLE")
  }
  return value
}

internal data class DocumentProof(
  val id: String,
  val name: String,
  val mime: String,
  val size: Long?,
  val modified: Long?,
  val flags: Long,
) {
  val directory: Boolean get() = mime == DocumentsContract.Document.MIME_TYPE_DIR
}

private data class Locator(val path: String, val proof: DocumentProof)
private data class PendingEntry(val value: Map<String, Any?>, val cost: Int)

private class ChildCursor(
  val id: String,
  val directory: Locator,
  val source: Cursor,
) {
  val changed = AtomicBoolean(false)
  val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
    override fun onChange(selfChange: Boolean) { changed.set(true) }
  }
  var pending: PendingEntry? = null
  var done = false
  fun close() {
    try { source.unregisterContentObserver(observer) } finally { source.close() }
  }
}

/** A SAF tree capability remains native. Only authenticated, session-local
 * locators leave it, and every metadata/open call uses a tree-qualified URI.
 * DocumentsProvider enforces tree containment on those query/open endpoints.
 * No persistable permission, filesystem path, copy or original mutation exists. */
internal class DirectorySession(
  val handle: String,
  private val resolver: ContentResolver,
  private val tree: Uri,
  private val root: DocumentProof,
) {
  private val lock = Any()
  private val secret = ByteArray(32).also { SecureRandom().nextBytes(it) }
  private var closed = false
  private var occupied = false
  private var signal: CancellationSignal? = null
  private var descriptor: ParcelFileDescriptor? = null
  private var children: ChildCursor? = null
  private var interruptFinished = false
  private var interruptStarted = false
  private var closeProblem = false
  private var fileCount = 0L
  private var directoryCount = 1L
  private var byteCount = 0L
  val finished = CompletableFuture<Unit>()

  fun displayName(): String = root.name

  fun deliver(work: () -> Unit) = synchronized(lock) {
    current()
    work()
  }

  fun begin(): CancellationSignal = synchronized(lock) {
    current()
    if (occupied) fail("BUSY")
    occupied = true
    CancellationSignal().also { signal = it }
  }

  fun end() = synchronized(lock) {
    occupied = false
    signal = null
    finishIfClosed()
  }

  fun current() = synchronized(lock) {
    if (closed) fail("CANCELLED")
  }

  fun isCancelled(): Boolean = synchronized(lock) { closed }

  /** Logical fencing never waits behind provider IO. Physical cancellation is
   * performed separately; closeAsync waits until it and the real operation end. */
  fun fence(): Boolean = synchronized(lock) {
    closed = true
    if (interruptStarted) false else { interruptStarted = true; true }
  }

  fun interrupt() {
    val resources = synchronized(lock) { Triple(signal, descriptor, children) }
    var problem = false
    try { resources.first?.cancel() } catch (_: Exception) { problem = true }
    try { resources.second?.close() } catch (_: Exception) { problem = true }
    try { resources.third?.close() } catch (_: Exception) { problem = true }
    synchronized(lock) {
      interruptFinished = true
      closeProblem = problem
      finishIfClosed()
    }
  }

  private fun finishIfClosed() {
    if (closed && !occupied && interruptFinished && !finished.isDone) {
      secret.fill(0)
      if (!closeProblem) { children = null; descriptor = null }
      if (closeProblem) finished.completeExceptionally(DirectoryFailure("IO"))
      else finished.complete(Unit)
    }
  }

  private fun uri(id: String): Uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)

  private fun cursorHealthy(cursor: Cursor) {
    val extras = cursor.extras
    if (extras.getBoolean(DocumentsContract.EXTRA_LOADING, false) ||
      extras.containsKey(DocumentsContract.EXTRA_ERROR)) fail("UNAVAILABLE")
    current()
  }

  private fun string(cursor: Cursor, name: String): String {
    val index = cursor.getColumnIndex(name)
    if (index < 0 || cursor.isNull(index)) fail("UNAVAILABLE")
    return safeString(cursor.getString(index) ?: fail("UNAVAILABLE"))
  }

  private fun number(cursor: Cursor, name: String, signed: Boolean = false): Long? {
    val index = cursor.getColumnIndex(name)
    if (index < 0 || cursor.isNull(index)) return null
    if (cursor.getType(index) != Cursor.FIELD_TYPE_INTEGER) fail("UNAVAILABLE")
    return cursor.getLong(index).also {
      if (it < (if (signed) -MAX_SAFE_INTEGER else 0) || it > MAX_SAFE_INTEGER) fail("UNAVAILABLE")
    }
  }

  private fun proof(cursor: Cursor): DocumentProof {
    val id = string(cursor, DocumentsContract.Document.COLUMN_DOCUMENT_ID)
    val name = string(cursor, DocumentsContract.Document.COLUMN_DISPLAY_NAME)
    val mime = string(cursor, DocumentsContract.Document.COLUMN_MIME_TYPE)
    val flags = number(cursor, DocumentsContract.Document.COLUMN_FLAGS) ?: fail("UNAVAILABLE")
    val modified = number(cursor, DocumentsContract.Document.COLUMN_LAST_MODIFIED, signed = true)?.takeIf { it != 0L }
    if (id.isEmpty() || name.isEmpty() || name == "." || name == ".." ||
      name.contains('/') || name.contains('\\') ||
      flags and DocumentsContract.Document.FLAG_VIRTUAL_DOCUMENT.toLong() != 0L) fail("UNAVAILABLE")
    val directory = mime == DocumentsContract.Document.MIME_TYPE_DIR
    val size = if (directory) null else number(cursor, DocumentsContract.Document.COLUMN_SIZE) ?: fail("UNAVAILABLE")
    if (!directory && (mime.isEmpty() || modified == null)) fail("UNAVAILABLE")
    return DocumentProof(id, name, mime, size, modified, flags)
  }

  private fun readProof(id: String, cancellation: CancellationSignal): DocumentProof {
    current()
    val cursor = resolver.query(uri(id), PROJECTION, null, null, null, cancellation) ?: fail("UNAVAILABLE")
    return cursor.use {
      cursorHealthy(it)
      if (!it.moveToFirst()) fail("CHANGED")
      val value = proof(it)
      if (value.id != id || it.moveToNext()) fail("CHANGED")
      cursorHealthy(it)
      value
    }
  }

  private fun unchanged(locator: Locator, cancellation: CancellationSignal) {
    if (readProof(locator.proof.id, cancellation) != locator.proof) fail("CHANGED")
  }

  private fun mac(bytes: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
    init(SecretKeySpec(secret, "HmacSHA256"))
    doFinal(bytes)
  }

  private fun token(locator: Locator): String {
    val p = locator.proof
    // Compact exact UTF-16 avoids JSON's six-character escaping expansion for
    // control characters. Provider document IDs remain independently bounded;
    // an unrepresentable locator refuses the complete selection visibly.
    val capacity = 1L + 12 + 2L * (locator.path.length + p.id.length + p.mime.length) + 2 + 24
    if (capacity > TOKEN_BYTES * 3 / 4 - 64) fail("LIMIT")
    val buffer = ByteArrayOutputStream(capacity.toInt())
    DataOutputStream(buffer).use { out ->
      fun string(value: String) {
        out.writeInt(value.length)
        value.forEach { out.writeChar(it.code) }
      }
      out.writeByte(1)
      string(locator.path)
      string(p.id)
      string(p.mime)
      out.writeBoolean(p.size != null)
      p.size?.let { out.writeLong(it) }
      out.writeBoolean(p.modified != null)
      p.modified?.let { out.writeLong(it) }
      out.writeLong(p.flags)
    }
    val payload = buffer.toByteArray()
    return (Base64.encodeToString(payload, B64) + "." + Base64.encodeToString(mac(payload), B64))
      .also { if (it.length > TOKEN_BYTES) fail("LIMIT") }
  }

  private fun locator(value: String?): Locator {
    if (value == null) return Locator("", root)
    if (value.length > TOKEN_BYTES || !value.matches(Regex("[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{43}"))) fail("INVALID")
    try {
      val parts = value.split('.')
      val payload = Base64.decode(parts[0], B64)
      val signature = Base64.decode(parts[1], B64)
      if (!MessageDigest.isEqual(mac(payload), signature)) fail("INVALID")
      val decoded = DataInputStream(ByteArrayInputStream(payload)).use { input ->
        fun string(): String {
          val length = input.readInt()
          if (length < 0 || length > MAX_PATH_UNITS || length > input.available() / 2) fail("INVALID")
          return safeString(String(CharArray(length) { input.readChar() }))
        }
        if (input.readUnsignedByte() != 1) fail("INVALID")
        val path = string()
        if (path.isEmpty() || path.split('/').any { it.isEmpty() || it == "." || it == ".." } ||
          path.contains('\\') || path.split('/').size > MAX_DEPTH) fail("INVALID")
        val id = string()
        val mime = string()
        val size = if (input.readBoolean()) input.readLong() else null
        val modified = if (input.readBoolean()) input.readLong() else null
        val flags = input.readLong()
        if (input.available() != 0) fail("INVALID")
        Locator(path, DocumentProof(id, path.substringAfterLast('/'), mime, size, modified, flags))
      }
      if (token(decoded) != value) fail("INVALID")
      return decoded
    } catch (error: DirectoryFailure) { throw error }
    catch (_: Exception) { fail("INVALID") }
  }

  fun open(directory: String?, cancellation: CancellationSignal): Map<String, Any?> {
    if (children != null) fail("BUSY")
    val locator = locator(directory)
    if (!locator.proof.directory) fail("INVALID")
    unchanged(locator, cancellation)
    // A complete verification census may enumerate the same immutable tree a
    // second time. Bounds apply per root traversal, not cumulative API reads.
    // The JS disk-backed inventory independently enforces global uniqueness.
    if (directory == null) { fileCount = 0; directoryCount = 1; byteCount = 0 }
    val childUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, locator.proof.id)
    val cursor = resolver.query(childUri, PROJECTION, null, null, null, cancellation) ?: fail("UNAVAILABLE")
    var adopted = false
    try {
      cursorHealthy(cursor)
      val child = ChildCursor(UUID.randomUUID().toString(), locator, cursor)
      cursor.registerContentObserver(child.observer)
      unchanged(locator, cancellation)
      synchronized(lock) { current(); children = child; adopted = true }
      return mapOf("cursor" to child.id, "identity" to Base64.encodeToString(mac(locator.proof.id.toByteArray(Charsets.UTF_8)), B64))
    } finally { if (!adopted) cursor.close() }
  }

  private fun entry(parent: Locator, p: DocumentProof): PendingEntry {
    val path = safeString(if (parent.path.isEmpty()) p.name else parent.path + "/" + p.name)
    if (path.split('/').size > MAX_DEPTH) fail("LIMIT")
    val token = token(Locator(path, p))
    // Exact typed-tree-v1 entry accounting (kind, path, token, size, mtime).
    // Native/provider buffers remain a separate OS bound.
    val cost = (if (p.directory) 123 else 129) + path.length * 2 + token.length * 2
    if (cost > ENTRY_BYTES) fail("LIMIT")
    if (p.directory) {
      if (++directoryCount > MAX_ITEMS) fail("LIMIT")
    } else {
      if (++fileCount > MAX_ITEMS) fail("LIMIT")
      val size = p.size ?: fail("UNAVAILABLE")
      if (size > MAX_BYTES - byteCount) fail("LIMIT")
      byteCount += size
    }
    return PendingEntry(mapOf(
      "kind" to if (p.directory) "directory" else "file", "path" to path, "token" to token,
      "size" to p.size, "lastModified" to if (p.directory) null else p.modified,
    ), cost)
  }

  fun next(id: String, cancellation: CancellationSignal): Map<String, Any?> {
    val child = children ?: fail("INVALID")
    if (child.id != id || child.done) fail("INVALID")
    unchanged(child.directory, cancellation)
    val entries = ArrayList<Map<String, Any?>>(PAGE_ENTRIES)
    var bytes = 43 // Exact typed-tree-v1 page map/array/boolean framing.
    while (entries.size < PAGE_ENTRIES) {
      current()
      if (child.changed.get()) fail("CHANGED")
      cursorHealthy(child.source)
      val pending = child.pending ?: if (child.source.moveToNext()) {
        entry(child.directory, proof(child.source))
      } else {
        cursorHealthy(child.source)
        unchanged(child.directory, cancellation)
        if (child.changed.get()) fail("CHANGED")
        child.done = true
        break
      }
      if (bytes + pending.cost > PAGE_BYTES) { child.pending = pending; break }
      child.pending = null
      entries.add(pending.value)
      bytes += pending.cost
    }
    current()
    if (child.changed.get()) fail("CHANGED")
    return mapOf("entries" to entries, "done" to child.done)
  }

  fun closeChildren(id: String) {
    val child = children ?: fail("INVALID")
    if (child.id != id) fail("INVALID")
    if (!child.done || child.changed.get()) fail("CHANGED")
    child.close()
    synchronized(lock) { if (children === child) children = null }
  }

  fun verify(directory: String?, cancellation: CancellationSignal) {
    val locator = locator(directory)
    if (!locator.proof.directory) fail("INVALID")
    unchanged(locator, cancellation)
  }

  fun read(value: String, start: Double, end: Double, cancellation: CancellationSignal): ByteArray {
    if (!start.isFinite() || !end.isFinite() || start % 1 != 0.0 || end % 1 != 0.0 ||
      start < 0 || end < start || end > MAX_SAFE_INTEGER.toDouble() || end - start > READ_BYTES) fail("INVALID")
    val locator = locator(value)
    if (locator.proof.directory || end > (locator.proof.size ?: fail("INVALID")).toDouble()) fail("INVALID")
    unchanged(locator, cancellation)
    val fd = resolver.openFileDescriptor(uri(locator.proof.id), "r", cancellation) ?: fail("UNAVAILABLE")
    try {
      synchronized(lock) { current(); descriptor = fd }
      val before = Os.fstat(fd.fileDescriptor)
      if (!OsConstants.S_ISREG(before.st_mode) || before.st_size != locator.proof.size) fail("UNAVAILABLE")
      if (Os.lseek(fd.fileDescriptor, start.toLong(), OsConstants.SEEK_SET) != start.toLong()) fail("UNAVAILABLE")
      val bytes = ByteArray((end - start).toInt())
      var offset = 0
      while (offset < bytes.size) {
        current()
        cancellation.throwIfCanceled()
        val read = Os.read(fd.fileDescriptor, bytes, offset, bytes.size - offset)
        if (read <= 0) fail("CHANGED")
        offset += read
      }
      val after = Os.fstat(fd.fileDescriptor)
      if (before.st_dev != after.st_dev || before.st_ino != after.st_ino || before.st_size != after.st_size ||
        before.st_mtime != after.st_mtime || before.st_ctime != after.st_ctime) fail("CHANGED")
      if (Build.VERSION.SDK_INT >= 27 &&
        (before.st_mtim.tv_nsec != after.st_mtim.tv_nsec || before.st_ctim.tv_nsec != after.st_ctim.tv_nsec)) fail("CHANGED")
      unchanged(locator, cancellation)
      current()
      return bytes
    } finally {
      fd.close()
      synchronized(lock) { if (descriptor === fd) descriptor = null }
    }
  }

  companion object {
    val PROJECTION = arrayOf(
      DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
      DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE,
      DocumentsContract.Document.COLUMN_LAST_MODIFIED, DocumentsContract.Document.COLUMN_FLAGS,
    )

    fun create(handle: String, resolver: ContentResolver, uri: Uri, cancellation: CancellationSignal): DirectorySession {
      if (uri.scheme != "content" || uri.authority.isNullOrEmpty() || !DocumentsContract.isTreeUri(uri)) fail("UNAVAILABLE")
      val id = safeString(DocumentsContract.getTreeDocumentId(uri))
      // A temporary instance has no externally reachable capability until its
      // root proof has been read successfully and the module admits it.
      val probe = DirectorySession(handle, resolver, uri, DocumentProof(id, "", DocumentsContract.Document.MIME_TYPE_DIR, null, null, 0))
      val proof = probe.readProof(id, cancellation)
      if (!proof.directory) fail("UNAVAILABLE")
      probe.secret.fill(0)
      return DirectorySession(handle, resolver, uri, proof)
    }
  }
}
