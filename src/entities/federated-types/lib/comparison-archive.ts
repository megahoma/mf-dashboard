import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deserialize, serialize } from "node:v8";
import crc32 from "buffer-crc32";
import { Entry, fromBufferPromise } from "yauzl";
import { filesFingerprint, sha256 } from "../../../shared/lib/fingerprint.ts";
import { isRecord } from "../../../shared/lib/record.ts";
import {
  MAX_ARCHIVE_INDEX_ENTRIES,
  MAX_ARCHIVE_INDEX_EXPANDED_BYTES,
  MAX_ENCODED_ARCHIVE_INDEX_LENGTH,
  type ComparisonArchive,
  type EncodedArchiveIndex,
} from "../models/install.ts";
import { checkedZipEntryName, unzipError } from "./archive.ts";
import { verifyOwnedTypesDirectory, type OwnedTypesDirectory } from "./destination.ts";
import { assertTreeInside, readTree } from "./types-tree.ts";

const MAX_ENTRY_NAME = 4_096;
const MAX_EXTRA_FIELDS = 200_000;
const MAX_PORTABLE_PATH_COMPONENTS = 80_000;
const MAX_PORTABLE_COMPONENT_LENGTH = 255;
const DATA_DESCRIPTOR_FLAG = 0x08;
const INVALID_WINDOWS_PATH = /[:*?"<>|]|[. ](?:\/|$)/;
const WINDOWS_DEVICE_NAME = /(?:^|\/)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[./]|$)/i;

type ArchiveIndex = { entries: Map<string, string>; directories: string[]; portablePaths?: true };
type PortableComponent = { id: number; spelling: string };
type ExtractedArchive = { folder: string; files: ReturnType<typeof readTree> };

export async function indexComparisonArchive(
  bytes: Uint8Array,
  checkPortablePaths?: true,
): Promise<ComparisonArchive> {
  const { entryIndex: encoded, ...metadata } = encodeArchive(
    await readArchive(bytes, undefined, checkPortablePaths),
  );
  // Keep the index shared so every consumer can compare against it without copying ZIP names.
  const entryIndex = new Uint8Array(new SharedArrayBuffer(encoded.length));
  entryIndex.set(encoded);
  return { ...metadata, entryIndex };
}

export async function indexVerifiedArchive(
  bytes: Uint8Array,
  folder: string,
  files: ReturnType<typeof readTree>,
): Promise<EncodedArchiveIndex | undefined> {
  const index = await readArchive(bytes, undefined, true, { folder, files }).catch(() => undefined);
  if (!index) return;
  const { fileCount, contentHash, entryIndex } = encodeArchive(index);
  if (Math.ceil(entryIndex.length / 3) * 4 <= MAX_ENCODED_ARCHIVE_INDEX_LENGTH)
    return { fileCount, contentHash, entryIndex: entryIndex.toString("base64") };
}

export function decodeVerifiedArchiveIndex(
  archive: EncodedArchiveIndex,
): ComparisonArchive | undefined {
  if (archive.entryIndex.length > MAX_ENCODED_ARCHIVE_INDEX_LENGTH) return;
  try {
    const encoded = Buffer.from(archive.entryIndex, "base64");
    const index: unknown = deserialize(encoded);
    if (!isRecord(index)) return;
    const { entries, directories } = index;
    if (
      !(entries instanceof Map) ||
      entries.size !== archive.fileCount ||
      entries.size === 0 ||
      !Array.isArray(directories) ||
      entries.size + directories.length > MAX_ARCHIVE_INDEX_ENTRIES
    )
      return;
    const spellings = new Map<string, PortableComponent>();
    const validName = (name: unknown): name is string =>
      typeof name === "string" &&
      name.length > 0 &&
      name.length <= MAX_ENTRY_NAME &&
      !name.startsWith("/") &&
      path.posix.normalize(name) === name &&
      isPortablePath(name, spellings);
    for (const [name, digest] of entries) {
      if (!validName(name) || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return;
    }
    let previous = "";
    for (const name of directories) {
      if (!validName(name) || name <= previous || entries.has(name)) return;
      previous = name;
    }
    const entryIndex = new Uint8Array(new SharedArrayBuffer(encoded.length));
    entryIndex.set(encoded);
    return { ...archive, entryIndex, portablePaths: true };
  } catch {
    return undefined;
  }
}

function encodeArchive({ entries, directories, portablePaths }: ArchiveIndex) {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    fileCount: entries.size,
    contentHash: sha256(JSON.stringify(sorted)),
    entryIndex: serialize({ entries, directories }),
    portablePaths,
  };
}

export async function extractBoundedArchive(
  bytes: Uint8Array,
  staging: OwnedTypesDirectory,
): Promise<string> {
  await readArchive(bytes, staging);
  verifyOwnedTypesDirectory(staging);
  assertTreeInside(staging.folder, { rejectHardLinks: true });
  return filesFingerprint(readTree(staging.folder));
}

async function readArchive(
  bytes: Uint8Array,
  staging?: OwnedTypesDirectory,
  checkPortablePaths?: true,
  extracted?: ExtractedArchive,
): Promise<ArchiveIndex> {
  try {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const archive = await fromBufferPromise(buffer, {
      decodeStrings: false,
      validateEntrySizes: true,
    });
    try {
      if (archive.entryCount > MAX_ARCHIVE_INDEX_ENTRIES) throw new Error("too many ZIP entries");
      const files = new Map<string, Entry>();
      const directories: string[] = [];
      const seen = new Set<string>();
      let spellings = checkPortablePaths ? new Map<string, PortableComponent>() : undefined;
      const records: { start: number; end: number }[] = [];
      let remainingExpanded = MAX_ARCHIVE_INDEX_EXPANDED_BYTES;
      let remainingCompressed = buffer.length;
      let remainingExtraFields = MAX_EXTRA_FIELDS;
      let remainingIndexBytes = (MAX_ENCODED_ARCHIVE_INDEX_LENGTH * 3) / 4;
      for await (const entry of archive.eachEntry()) {
        remainingExtraFields -= entry.extraFields.length;
        if (remainingExtraFields < 0) throw new Error("ZIP exceeds extra field limit");
        if (entry.fileNameRaw.length > MAX_ENTRY_NAME) throw new Error("invalid ZIP entry name");
        if (extracted) {
          remainingIndexBytes -= entry.fileNameRaw.length + 72;
          if (remainingIndexBytes < 0) throw new Error("ZIP index exceeds size limit");
        }
        // Install uses the UTF-8 central filename, including when an extra field offers an alias.
        const rawName = entry.fileNameRaw.toString("utf8");
        const filename = checkedZipEntryName(rawName);
        const directory = filename.endsWith("/");
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode === 0o120000) throw new Error(`symlink ${filename}`);
        remainingCompressed -= entry.compressedSize;
        if (remainingCompressed < 0) throw new Error("ZIP exceeds compressed size limit");
        const { fileDataStart } = await archive.readLocalFileHeaderPromise(entry, {
          minimal: true,
        });
        const start = entry.relativeOffsetOfLocalHeader;
        records.push({
          start,
          end: fileDataStart + entry.compressedSize,
        });
        const name = path.posix.normalize(filename).replace(/\/$/, "");
        if (
          spellings &&
          (rawName !== (directory ? `${name}/` : name) ||
            (mode && mode !== (directory ? 0o040000 : 0o100000)) ||
            !isPortablePath(name, spellings))
        )
          spellings = undefined;
        if (extracted && !spellings)
          throw new Error("ZIP entry requires destination-specific extraction");
        if (name === "." && directory) continue;
        if (!name || name === "." || seen.has(name))
          throw new Error("invalid or duplicate ZIP entry");
        if (
          staging &&
          process.platform === "win32" &&
          (INVALID_WINDOWS_PATH.test(name) || WINDOWS_DEVICE_NAME.test(name))
        )
          throw new Error("invalid Windows ZIP entry name");
        seen.add(name);
        if (directory) {
          if (entry.uncompressedSize !== 0) throw new Error("ZIP directory has content");
          directories.push(name);
          continue;
        }
        // A local header may contain a placeholder CRC when a data descriptor is in use.
        const localFlags = buffer.readUInt16LE(start + 6);
        if (
          !((localFlags | entry.generalPurposeBitFlag) & DATA_DESCRIPTOR_FLAG) &&
          buffer.readUInt32LE(start + 14) !== entry.crc32
        )
          throw new Error(`inconsistent ZIP CRC for ${name}`);
        remainingExpanded -= entry.uncompressedSize;
        if (remainingExpanded < 0) throw new Error("ZIP exceeds expanded size limit");
        // Retain only the fields the decoder needs to open the stream in the second pass.
        files.set(
          name,
          Object.assign(new Entry(), {
            relativeOffsetOfLocalHeader: start,
            generalPurposeBitFlag: entry.generalPurposeBitFlag,
            compressionMethod: entry.compressionMethod,
            compressedSize: entry.compressedSize,
            uncompressedSize: entry.uncompressedSize,
            crc32: entry.crc32,
          }),
        );
      }
      if (!files.size) throw new Error("archive has no files");
      records.sort((a, b) => a.start - b.start);
      for (let index = 1; index < records.length; index++) {
        if (records[index].start < records[index - 1].end)
          throw new Error("overlapping ZIP records");
      }
      // With a trailing slash, a parent and its descendants sort together.
      const paths = [...seen].map((name) => `${name}/`).sort();
      for (let index = 0; index + 1 < paths.length; index++) {
        const prefix = paths[index];
        if (paths[index + 1].startsWith(prefix) && files.has(prefix.slice(0, -1)))
          throw new Error("ZIP file conflicts with a directory");
      }
      const extractedFiles =
        extracted && new Map(extracted.files.map(({ name, bytes }) => [name, bytes]));
      if (
        extracted &&
        (extractedFiles?.size !== files.size ||
          directoriesPresent(extracted.folder, [...directories].sort()) !== true)
      )
        throw new Error("ZIP entries differ from the extracted tree");
      const entries = new Map<string, string>();
      if (staging) {
        verifyOwnedTypesDirectory(staging);
        for (const directory of directories)
          fs.mkdirSync(path.join(staging.folder, directory), { recursive: true });
      }
      for (const [name, entry] of files) {
        if (extractedFiles) {
          // Verify the entries using bytes the SDK already extracted.
          const content = extractedFiles.get(name);
          if (
            !content ||
            content.byteLength !== entry.uncompressedSize ||
            (entry.generalPurposeBitFlag & 1) !== 0 ||
            (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) ||
            crc32.unsigned(Buffer.from(content.buffer, content.byteOffset, content.byteLength)) !==
              entry.crc32
          )
            throw new Error("ZIP entries differ from the extracted tree");
          entries.set(name, sha256(content));
          continue;
        }
        const digest = staging ? undefined : createHash("sha256");
        if (staging) verifyOwnedTypesDirectory(staging);
        const target = staging && path.join(staging.folder, name);
        if (target) fs.mkdirSync(path.dirname(target), { recursive: true });
        const fd = target ? fs.openSync(target, "wx") : undefined;
        try {
          let crc = 0;
          for await (const chunk of await archive.openReadStreamPromise(entry)) {
            crc = crc32.unsigned(chunk, crc);
            digest?.update(chunk);
            if (fd !== undefined) fs.writeFileSync(fd, chunk);
          }
          if (crc !== entry.crc32) throw new Error(`invalid CRC for ${name}`);
          if (digest) entries.set(name, digest.digest("hex"));
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }
      return {
        entries,
        directories: directories.sort(),
        portablePaths: spellings ? true : undefined,
      };
    } finally {
      archive.close();
    }
  } catch (error) {
    throw unzipError(error);
  }
}

function isPortablePath(name: string, spellings: Map<string, PortableComponent>): boolean {
  // A reusable index needs identical names even on filesystems that fold case or normalize Unicode.
  if (
    /[^\w.@+$/()-]/.test(name) ||
    INVALID_WINDOWS_PATH.test(name) ||
    WINDOWS_DEVICE_NAME.test(name)
  )
    return false;
  let parent = 0;
  for (const part of name.split("/")) {
    if (part.length > MAX_PORTABLE_COMPONENT_LENGTH) return false;
    const key = `${parent}/${part.toLowerCase()}`;
    let component = spellings.get(key);
    if (!component) {
      if (spellings.size >= MAX_PORTABLE_PATH_COMPONENTS) return false;
      component = { id: spellings.size + 1, spelling: part };
      spellings.set(key, component);
    }
    if (component.spelling !== part) return false;
    parent = component.id;
  }
  return true;
}

export function matchesArchiveFiles(
  destination: string,
  files: ReturnType<typeof readTree>,
  archive: ComparisonArchive,
): boolean {
  const comparison = compareArchiveFiles(destination, files, archive, !archive.portablePaths);
  return archive.portablePaths ? comparison?.exact === true : comparison !== undefined;
}

export function compareArchiveFiles(
  destination: string,
  files: ReturnType<typeof readTree>,
  archive: ComparisonArchive,
  allowAliases: boolean,
): { exact: boolean } | undefined {
  if (files.length !== archive.fileCount) return;

  const remaining = new Map(files.map(({ name, bytes }) => [name, bytes]));
  const directories = new Map<string, InstalledDirectory>();
  let root: string | undefined;
  let exact = true;
  const index = deserialize(archive.entryIndex) as ArchiveIndex;
  const { entries } = index;
  for (const [name, digest] of entries) {
    let installed = name;
    if (!remaining.has(name)) {
      if (!allowAliases) return;
      if (process.platform === "win32" && INVALID_WINDOWS_PATH.test(name)) return;
      try {
        root ??= fs.realpathSync.native(destination);
        const canonical = fs.realpathSync.native(path.join(root, name));
        installed = path.relative(root, canonical).split(path.sep).join("/");
        // Some filesystems resolve names case-insensitively without canonicalizing their spelling.
        if (!remaining.has(installed) && installed === name)
          installed = spelledPath(root, name, directories);
        if (!remaining.has(installed) || !isFilesystemAlias(root, name, installed)) return;
        exact = false;
      } catch {
        return;
      }
    }
    const bytes = remaining.get(installed);
    if (!bytes || sha256(bytes) !== digest) return;
    remaining.delete(installed);
  }
  if (remaining.size) return;
  const explicitDirectories = directoriesPresent(destination, index.directories);
  if (explicitDirectories !== undefined) return { exact: exact && explicitDirectories };
}

// A missing directory is compatible with a read-only destination, while a non-directory is not.
function directoriesPresent(destination: string, names: readonly string[]): boolean | undefined {
  let previous: string[] = [];
  let existingDepth = 0;
  let present = true;
  try {
    for (const name of names) {
      if (process.platform === "win32" && INVALID_WINDOWS_PATH.test(name)) return;
      const parts = name.split("/");
      let shared = 0;
      while (shared < parts.length && parts[shared] === previous[shared]) shared++;
      previous = parts;
      // Sorted names let siblings reuse checked ancestors, including a missing directory.
      if (shared > existingDepth) continue;
      existingDepth = shared;
      let folder = path.join(destination, ...parts.slice(0, shared));
      for (const part of parts.slice(shared)) {
        folder = path.join(folder, part);
        const entry = fs.lstatSync(folder, { throwIfNoEntry: false });
        if (!entry) {
          present = false;
          break;
        }
        if (!entry.isDirectory()) return;
        existingDepth++;
      }
    }
    return present;
  } catch {
    return;
  }
}

type InstalledDirectory = {
  names: Set<string>;
  byId?: Map<string, string | null>;
};

function spelledPath(root: string, name: string, directories: Map<string, InstalledDirectory>) {
  const parts: string[] = [];
  for (const part of name.split("/")) {
    let directory = directories.get(root);
    if (!directory) {
      directory = { names: new Set(fs.readdirSync(root)) };
      directories.set(root, directory);
    }
    let actual = part;
    if (!directory.names.has(part)) {
      const id = fileId(path.join(root, part));
      if (!id) return "";
      if (!directory.byId) {
        directory.byId = new Map();
        for (const entry of directory.names) {
          const key = fileId(path.join(root, entry));
          if (key) directory.byId.set(key, directory.byId.has(key) ? null : entry);
        }
      }
      const spelling = directory.byId.get(id);
      if (!spelling) return "";
      actual = spelling;
    }
    parts.push(actual);
    root = path.join(root, actual);
  }
  return parts.join("/");
}

function fileId(file: string): string | null {
  const stat = fs.lstatSync(file, { bigint: true });
  return stat.ino !== 0n && (stat.isFile() || stat.isDirectory())
    ? `${stat.dev}:${stat.ino}`
    : null;
}

function isFilesystemAlias(root: string, requested: string, installed: string): boolean {
  const parts = installed.split("/");
  const aliases = requested.split("/");
  if (parts.length !== aliases.length) return false;
  for (const [index, part] of parts.entries()) {
    const actual = path.join(root, part);
    const alias = aliases[index];
    if (alias !== part) {
      const id = fileId(actual);
      if (!id || fileId(path.join(root, alias)) !== id) return false;
    }
    root = actual;
  }
  return true;
}
