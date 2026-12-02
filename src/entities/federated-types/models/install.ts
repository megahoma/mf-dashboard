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
  archiveCheckMs?: number;
  archiveWriteMs?: number;
};

export type ComparisonArchive = {
  fileCount: number;
  contentHash: string;
  entryIndex: Uint8Array<SharedArrayBuffer>;
};

export type ArchiveComparison = InstallTypesResult & {
  matches: boolean;
};
