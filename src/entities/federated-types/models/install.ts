import type { LogContext } from "../../../shared/models/logging.ts";

export type ZipEntry = {
  name: string;
  directory: boolean;
  symlink: boolean;
};

export type ZipArchive = {
  entries(): ZipEntry[];
  extractTo(dir: string): void;
};

type AdmZipEntry = {
  entryName: string;
  isDirectory: boolean;
  header?: { attr?: number };
};

export type AdmZipFile = {
  getEntries(): AdmZipEntry[];
  extractAllTo(dir: string, overwrite: boolean): void;
};

export type InstallTypesInput = {
  url: string;
  destination: string;
  appDir: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  expectedZipHash?: string;
  beforeReplace?: () => void;
  signal?: AbortSignal;
  log?: LogContext;
};

export type InstallTypesResult = {
  zipHash: string;
  filesFingerprint: string;
};

export type LocalTypesInstallTimings = {
  zipReadMs?: number;
  installedTreeMs?: number;
  installedReadMs?: number;
  archiveCheckMs?: number;
  archiveWriteMs?: number;
};

export type ComparisonArchive = {
  fileCount: number;
  contentHash: string;
  entryIndex: Uint8Array<SharedArrayBuffer>;
  portablePaths?: true;
};

export const MAX_ENCODED_ARCHIVE_INDEX_LENGTH = 8 * 1024 * 1024;
export const MAX_ARCHIVE_INDEX_ENTRIES = 20_000;
export const MAX_ARCHIVE_INDEX_EXPANDED_BYTES = 128 * 1024 * 1024;

export type EncodedArchiveIndex = Pick<ComparisonArchive, "fileCount" | "contentHash"> & {
  entryIndex: string;
};

export type ArchiveComparison = InstallTypesResult & {
  matches: boolean;
};

export const ARCHIVE_VERIFY_PROFILE_EVENT = "types.archive.verify.profile";
export const ARCHIVE_VERIFY_PHASES = [
  "openMs",
  "tempDirMs",
  "extractMs",
  "treeCheckMs",
  "readFilesMs",
  "indexMs",
  "cleanupMs",
] as const;
export type ArchiveVerifyPhase = (typeof ARCHIVE_VERIFY_PHASES)[number];
export type ArchiveVerifyProfile = Partial<Record<ArchiveVerifyPhase, number>> & {
  indexRequested: boolean;
  indexBuilt?: boolean;
  indexBuildMs?: number;
  indexSkipReason?: "file-count-limit" | "expanded-size-limit";
  zipBytes: number;
  files?: number;
};
