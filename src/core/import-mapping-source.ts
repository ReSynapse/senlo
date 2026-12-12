/** Bind an original root/manifest, never an export ID or inventory subset.
 * This validates the root declaration only. It does NOT verify ZIP volumes,
 * source chunks, item membership, provider metadata or destination ownership.
 * Import adapters must complete their existing archive/source verification. */
import { archiveSha256 } from "./archive-hash.ts";
import { decodeArchiveMetadata, encodeArchiveMetadata } from "./archive-metadata.ts";
import { decodeArchiveJson } from "./archive-json.ts";
import { sourceImportRoot } from "./contracts/mail-source-import.ts";
import { archiveV2Root, PORTABLE_V2_LIMITS } from "./contracts/mail-archive-v2.ts";
import { portableManifestSchema, type PortableManifest } from "./contracts/mail-export.ts";
import { importMappingSource, type ImportMappingSource } from "./contracts/import-mapping.ts";

export const IMPORT_MAPPING_SOURCE_LIMITS = Object.freeze({
  // Matches mail-source-publication.ts/rootHash, not the source file byte bound.
  sourceV2Bytes: 16 * 1024,
  portableV2Bytes: PORTABLE_V2_LIMITS.rootBytes,
  // Existing portable-mail-import.ts v1 manifest/ZIP declaration limits.
  portableV1ManifestBytes: 32 * 1024 * 1024,
});
const V1_VOLUME_BYTES = 100 * 1024 * 1024,
  V1_VOLUME_FILES = 10001;
export class ImportMappingSourceError extends Error {
  constructor() {
    super(
      "The complete original archive root is invalid, unsupported or exceeds its existing bound.",
    );
    this.name = "ImportMappingSourceError";
  }
}
function invalid(): never {
  throw new ImportMappingSourceError();
}
function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
function path(value: string) {
  if (
    !value ||
    value.length > 2000 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes(":")
  )
    invalid();
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) invalid();
  }
  if (value.split("/").some((part) => !part || part === "." || part === "..")) invalid();
  return value;
}
/** Mirrors v1's complete manifest-only accounting; descriptor/ZIP checks require
 * their actual objects and remain the existing parsePortableArchive's job. */
function checkV1(manifest: PortableManifest) {
  if (
    manifest.totalCount !== manifest.inventory.length ||
    manifest.totalCount !== manifest.messages.length
  )
    invalid();
  const inventory = new Map<string, string>();
  for (const item of manifest.inventory) {
    if (inventory.has(item.id)) invalid();
    inventory.set(item.id, item.fingerprint);
  }
  const messages = new Set<string>(),
    volumes = new Set<string>(),
    artifacts = new Set<string>();
  for (const [at, volume] of manifest.volumes.entries()) {
    if (
      volume.index !== at + 1 ||
      path(volume.filename).includes("/") ||
      !volume.filename.endsWith(".zip") ||
      volumes.has(volume.filename) ||
      volume.files.length > V1_VOLUME_FILES ||
      volume.size > V1_VOLUME_BYTES
    )
      invalid();
    volumes.add(volume.filename);
    const files = new Set<string>();
    for (const file of volume.files) {
      const key = path(file.path);
      if (files.has(key)) invalid();
      files.add(key);
      if (key !== "volume.json") {
        if (artifacts.has(key)) invalid();
        artifacts.add(key);
      }
    }
    if (!files.has("volume.json")) invalid();
  }
  const used = new Set<string>();
  const take = (value: string) => {
    const key = path(value);
    if (!artifacts.has(key) || used.has(key)) invalid();
    used.add(key);
  };
  for (const item of manifest.messages) {
    if (messages.has(item.id) || inventory.get(item.id) !== item.fingerprint) invalid();
    messages.add(item.id);
    take(item.emlPath);
    take(item.metadataPath);
    const attachments = new Set<string>();
    for (const file of item.attachmentPaths) {
      if (attachments.has(file.id)) invalid();
      attachments.add(file.id);
      take(file.path);
    }
  }
  if (used.size !== artifacts.size) invalid();
}

/** source-v2: exact canonical typed-tree root (same digest as source publication).
 * portable-v2: existing canonical UTF-8 JSON root (same digest as import recovery).
 * portable-v1: complete unchanged legacy UTF-8 JSON manifest bytes. Existing v1
 * accepts whitespace/key-order variants, so these intentionally hash differently.
 * No caller-supplied "already verified" flag or partial manifest is accepted. */
export function bindImportMappingSourceRoot(
  kind: ImportMappingSource["kind"],
  bytes: Uint8Array,
): ImportMappingSource {
  try {
    if (!(bytes instanceof Uint8Array)) invalid();
    if (kind === "source-v2") {
      if (bytes.length > IMPORT_MAPPING_SOURCE_LIMITS.sourceV2Bytes) invalid();
      const root = sourceImportRoot.parse(
        decodeArchiveMetadata(bytes, IMPORT_MAPPING_SOURCE_LIMITS.sourceV2Bytes),
      );
      // The authoritative source journal persists this root as JSON, then hashes
      // its typed encoding. JSON round-trip rejects typed-only negative-zero
      // variants that cannot be the stored original source root's representation.
      const stored = sourceImportRoot.parse(JSON.parse(JSON.stringify(root)));
      if (!equal(bytes, encodeArchiveMetadata(stored, IMPORT_MAPPING_SOURCE_LIMITS.sourceV2Bytes)))
        invalid();
    } else if (kind === "portable-v2") {
      archiveV2Root.parse(decodeArchiveJson(bytes, IMPORT_MAPPING_SOURCE_LIMITS.portableV2Bytes));
    } else if (kind === "portable-v1") {
      if (bytes.length > IMPORT_MAPPING_SOURCE_LIMITS.portableV1ManifestBytes) invalid();
      // Keep v1's existing fatal UTF-8/BOM and JSON acceptance. Do not canonicalize
      // or reserialize before hashing: unknown legacy JSON is still source bytes.
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      checkV1(portableManifestSchema.parse(value));
    } else invalid();
    return importMappingSource.parse({ kind, rootSha256: archiveSha256(bytes) });
  } catch {
    return invalid();
  }
}
