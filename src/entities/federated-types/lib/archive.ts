import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { filesFingerprint } from "../../../shared/lib/fingerprint.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import {
  ARCHIVE_VERIFY_PROFILE_EVENT,
  MAX_ARCHIVE_INDEX_ENTRIES,
  MAX_ARCHIVE_INDEX_EXPANDED_BYTES,
  type AdmZipFile,
  type ArchiveVerifyPhase,
  type ArchiveVerifyProfile,
  type ZipArchive,
  type ZipEntry,
} from "../models/install.ts";
import { assertTreeInside, readTree } from "./types-tree.ts";

export function checkedArchive(buffer: Buffer, appDir: string): ZipArchive {
  try {
    const archive = openArchive(buffer, appDir);
    const entries = archive.entries();
    if (!entries.some((entry) => !entry.directory)) throw new Error("unzip: archive has no files");
    for (const entry of entries) assertZipEntry(entry);
    return archive;
  } catch (error) {
    throw unzipError(error);
  }
}

export async function verifyArchiveBytes<T>(
  bytes: Uint8Array,
  appDir: string,
  inspect?: (folder: string, files: ReturnType<typeof readTree>) => Promise<T>,
  log?: LogContext,
  allowIndexFallback = false,
): Promise<T | undefined> {
  const profile: ArchiveVerifyProfile | undefined =
    log?.enabled?.("debug") === true
      ? { indexRequested: inspect !== undefined, zipBytes: bytes.byteLength }
      : undefined;
  let phase: ArchiveVerifyPhase | undefined;
  let started = 0;
  const track =
    profile &&
    ((next?: ArchiveVerifyPhase) => {
      const now = performance.now();
      if (phase) profile[phase] = Math.round(now - started);
      phase = next;
      started = now;
    });
  try {
    track?.("openMs");
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const archive = checkedArchive(buffer, appDir);
    track?.("tempDirMs");
    const staging = await mkdtemp(path.join(tmpdir(), "mf-install-check-"));
    try {
      let expandedBytes = 0;
      const onFileSize =
        inspect && allowIndexFallback
          ? (size: number) => {
              expandedBytes += size;
            }
          : undefined;
      const fileCount = extractCheckedTree(archive, staging, track, onFileSize);
      if (!inspect) {
        if (profile) profile.files = fileCount;
        return undefined;
      }
      const tooManyFiles = fileCount > MAX_ARCHIVE_INDEX_ENTRIES;
      if (
        allowIndexFallback &&
        (tooManyFiles || expandedBytes > MAX_ARCHIVE_INDEX_EXPANDED_BYTES)
      ) {
        if (profile) {
          profile.files = fileCount;
          profile.indexBuilt = false;
          profile.indexSkipReason = tooManyFiles ? "file-count-limit" : "expanded-size-limit";
        }
        return undefined;
      }
      try {
        track?.("readFilesMs");
        const files = readTree(staging);
        if (profile) profile.files = files.length;
        track?.("indexMs");
        const index = await inspect(staging, files);
        if (profile) profile.indexBuilt = index !== undefined;
        return index;
      } catch (error) {
        // Extraction and the tree checks have already passed.
        if (!allowIndexFallback) throw error;
        if (profile) profile.files ??= fileCount;
      }
    } finally {
      track?.("cleanupMs");
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    if (profile) {
      track?.();
      if (profile.readFilesMs !== undefined) {
        profile.indexBuilt ??= false;
        profile.indexBuildMs = profile.readFilesMs + (profile.indexMs ?? 0);
      }
      log?.event("debug", ARCHIVE_VERIFY_PROFILE_EVENT, profile);
    }
  }
}

export function extractArchive(archive: ZipArchive, staging: string): string {
  extractCheckedTree(archive, staging);
  return filesFingerprint(readTree(staging));
}

function extractCheckedTree(
  archive: ZipArchive,
  staging: string,
  track?: (phase: ArchiveVerifyPhase) => void,
  onFileSize?: (size: number) => void,
): number {
  track?.("extractMs");
  archive.extractTo(staging);
  track?.("treeCheckMs");
  return assertTreeInside(staging, { onFileSize });
}

function openArchive(buffer: Buffer, appDir: string): ZipArchive {
  const AdmZip = loadAdmZip(appDir);
  const zip = new AdmZip(buffer);
  return {
    entries() {
      return zip.getEntries().map((entry) => ({
        name: entry.entryName,
        directory: entry.isDirectory,
        symlink: isSymlink(entry.header?.attr ?? 0),
      }));
    },
    extractTo(dir: string) {
      zip.extractAllTo(dir, true);
    },
  };
}

function loadAdmZip(appDir: string): new (source: Buffer) => AdmZipFile {
  const appRequire = createRequire(path.join(appDir, "package.json"));
  try {
    return appRequire("adm-zip") as new (source: Buffer) => AdmZipFile;
  } catch {
    // adm-zip@0.6.0 is nested under dts-plugin, the same package the proved install used.
    const enhanced = appRequire.resolve("@module-federation/enhanced");
    const dts = createRequire(enhanced).resolve("@module-federation/dts-plugin");
    return createRequire(dts)("adm-zip") as new (source: Buffer) => AdmZipFile;
  }
}

function assertZipEntry(entry: ZipEntry): void {
  checkedZipEntryName(entry.name);
  if (entry.symlink) throw new Error(`unzip: symlink ${entry.name}`);
}

export function checkedZipEntryName(input: string): string {
  const name = input.replaceAll("\\", "/");
  if (name === "" || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new Error(`unzip: absolute entry ${input}`);
  }
  if (name.includes("\0")) throw new Error("unzip: invalid ZIP entry name");
  if (name.split("/").includes("..")) throw new Error(`unzip: traversal ${input}`);
  return name;
}

function isSymlink(attr: number): boolean {
  const mode = (attr >>> 16) & 0xffff;
  return (mode & 0o170000) === 0o120000;
}

export function unzipError(error: unknown): Error {
  if (error instanceof DiagnosticError) return error;
  if (error instanceof Error && error.message.startsWith("unzip:"))
    return new DiagnosticError(
      error.message,
      { stage: "archive", reason: "archive-invalid" },
      { cause: error },
    );
  return new DiagnosticError(`unzip: ${error instanceof Error ? error.message : error}`, {
    stage: "archive",
    reason: "archive-invalid",
  });
}
