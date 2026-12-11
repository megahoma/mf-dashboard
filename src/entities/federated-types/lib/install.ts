import fs from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { HTTP_CHECK_TIMEOUT_MS } from "../../../shared/config/http-body.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { filesFingerprint, sha256 } from "../../../shared/lib/fingerprint.ts";
import { discardHttpBody, readLimitedBody } from "../../../shared/lib/http-body.ts";
import { safeError } from "../../../shared/lib/logging.ts";
import { createKeyedLock } from "../../../shared/lib/queue.ts";
import { isRecord } from "../../../shared/lib/record.ts";
import { hasZipPrefix, readZipSnapshot } from "../../../shared/lib/zip.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { DEFAULT_TIMEOUT_MS } from "../config/install.ts";
import type { ConfirmationStore } from "../models/confirmations-types.ts";
import type {
  ArchiveComparison,
  ComparisonArchive,
  EncodedArchiveIndex,
  InstallTypesInput,
  InstallTypesResult,
  LocalTypesInstallTimings,
} from "../models/install.ts";
import { unzipError } from "./archive.ts";
import { decodeVerifiedArchiveIndex } from "./comparison-archive.ts";
import {
  ownedTypesDirectory,
  resolveTypesPath,
  typesPathEscape,
  verifyOwnedTypesDirectory,
} from "./destination.ts";
import {
  indexLocalArchiveAsync,
  readInstalledEvidenceAsync,
  runEvidenceTask,
  stageArchiveAsync,
  verifyGeneratedArchiveAsync,
} from "./evidence-worker-client.mts";

const destinationLock = createKeyedLock();
const workspaceZipIndexes = new WeakMap<ConfirmationStore, Map<string, ComparisonArchive>>();

// Download, check, then swap. The live types directory is not removed before the archive checks out.
export async function installTypesArchive(input: InstallTypesInput): Promise<InstallTypesResult> {
  input.signal?.throwIfAborted();
  const target = installTarget(input);
  return destinationLock(path.resolve(input.destination), async () => {
    const bytes = await loadZipBytes(input);
    const zipHash = verifyDownloadedZip(bytes, input.expectedZipHash);
    input.signal?.throwIfAborted();
    const staging = ownedTypesDirectory(
      fs.mkdtempSync(path.join(verifiedParent(target), ".install-")),
    );
    let published = false;
    try {
      const filesFingerprint = await stageArchiveAsync(
        bytes,
        input.appDir,
        staging,
        input.signal,
        true,
      );
      input.signal?.throwIfAborted();
      const backup = publishTypesDirectory(target, staging.folder, () => {
        input.beforeReplace?.();
        input.signal?.throwIfAborted();
        verifyOwnedTypesDirectory(staging);
      });
      published = true;
      if (backup) await removeInstallDirectory(target.verify, backup, input.log);
      return { zipHash, filesFingerprint };
    } catch (error) {
      input.signal?.throwIfAborted();
      throw unzipError(error);
    } finally {
      if (!published)
        await removeInstallDirectory(
          () => {
            target.verify();
            verifyOwnedTypesDirectory(staging);
          },
          staging.folder,
          input.log,
        );
    }
  });
}

type LocalArchiveIndex = (
  bytes: Buffer,
  zipHash: string,
  log?: LogContext,
) => Promise<ComparisonArchive | undefined>;

type LocalArchiveChecks = {
  producerIndex?: (
    bytes: Buffer,
    checkOnDemand: boolean,
    log?: LogContext,
  ) => Promise<ComparisonArchive | undefined>;
  indexArchive?: LocalArchiveIndex;
};

export function createLocalTypesInstallBatch(signal?: AbortSignal, workspace?: ConfirmationStore) {
  const workspaceIndexes =
    (workspace && workspaceZipIndexes.get(workspace)) ?? new Map<string, ComparisonArchive>();
  if (workspace) workspaceZipIndexes.set(workspace, workspaceIndexes);
  const producerIndexes = new Map<string, Promise<ComparisonArchive | undefined>>();
  const readOnlyIndexes = new Map<string, Promise<ComparisonArchive | undefined>>();
  const indexArchive: LocalArchiveIndex = (bytes, zipHash, log) => {
    let index = readOnlyIndexes.get(zipHash);
    if (!index) {
      index = indexLocalArchiveAsync(bytes, log, signal).catch(() => {
        signal?.throwIfAborted();
        return undefined;
      });
      readOnlyIndexes.set(zipHash, index);
    }
    return index;
  };
  return (
    input: Omit<Parameters<typeof installLocalTypesArchive>[0], "signal">,
    shared: boolean,
    producer?: { appDir: string; archiveIndex?: EncodedArchiveIndex; checkOnDemand?: true },
  ) => {
    if (!shared) {
      const index = producer?.archiveIndex;
      return installLocalTypesArchive(
        { ...input, signal },
        index ? { producerIndex: async () => decodeVerifiedArchiveIndex(index) } : undefined,
      );
    }
    const producerIndex: LocalArchiveChecks["producerIndex"] = producer
      ? async (bytes, checkOnDemand, log) => {
          const key = `${producer.appDir}\0${input.expectedZipHash}`;
          let pending = producerIndexes.get(key);
          const known = pending ? undefined : workspaceIndexes.get(key);
          if (known) {
            pending = Promise.resolve(known);
            producerIndexes.set(key, pending);
          }
          if (!pending && (producer.archiveIndex || (checkOnDemand && producer.checkOnDemand))) {
            pending = (async () => {
              const encoded =
                producer.archiveIndex ??
                (await verifyGeneratedArchiveAsync(
                  bytes,
                  producer.appDir,
                  true,
                  log,
                  signal,
                  log?.enabled?.("debug") || undefined,
                ));
              const index = encoded && decodeVerifiedArchiveIndex(encoded);
              if (index) {
                // Each decoded index can occupy several MiB. Keep the last few per workspace.
                if (workspaceIndexes.size >= 4)
                  workspaceIndexes.delete(workspaceIndexes.keys().next().value!);
                workspaceIndexes.set(key, index);
              }
              return index;
            })().catch(() => {
              signal?.throwIfAborted();
              return undefined;
            });
            producerIndexes.set(key, pending);
          }
          return pending;
        }
      : undefined;
    return installLocalTypesArchive({ ...input, signal }, { producerIndex, indexArchive });
  };
}

export async function installLocalTypesArchive(
  input: Pick<InstallTypesInput, "destination" | "appDir" | "beforeReplace" | "signal" | "log"> & {
    zipPath: string;
    expectedZipHash: string;
    confirmedFilesFingerprint?: string;
    captureZipRevision?: boolean;
    timings?: LocalTypesInstallTimings;
  },
  archiveChecks?: LocalArchiveChecks,
): Promise<InstallTypesResult & { changed: boolean; zipRevision?: string }> {
  input.signal?.throwIfAborted();
  const target = installTarget(input);
  const { timings } = input;
  async function measure<T>(phase: keyof LocalTypesInstallTimings, work: () => T | Promise<T>) {
    if (!timings) return work();
    const started = performance.now();
    try {
      return await work();
    } finally {
      timings[phase] = (timings[phase] ?? 0) + Math.round(performance.now() - started);
    }
  }
  return destinationLock(path.resolve(input.destination), async () => {
    input.signal?.throwIfAborted();
    const { bytes, ...archive } = await measure("zipReadMs", async () => {
      const { bytes, revision } = input.captureZipRevision
        ? await readZipSnapshot(input.zipPath, input.signal)
        : {
            bytes: await readFile(input.zipPath, { signal: input.signal }).catch(
              (error: unknown) => {
                input.signal?.throwIfAborted();
                throw error;
              },
            ),
            revision: null,
          };
      input.signal?.throwIfAborted();
      return { bytes, zipHash: sha256(bytes), ...(revision !== null && { zipRevision: revision }) };
    });
    const { zipHash } = archive;
    if (zipHash !== input.expectedZipHash)
      throw new DiagnosticError("unzip: local ZIP changed during the update", {
        stage: "archive",
        reason: "fingerprint-mismatch",
      });
    target.verify();
    const producerIndex = archiveChecks?.producerIndex;
    const getIndex = (checkOnDemand: boolean) =>
      measure("archiveCheckMs", () => producerIndex?.(bytes, checkOnDemand, input.log));
    const recordInstalledRead = (durationMs: number | undefined) => {
      if (timings && durationMs !== undefined)
        timings.installedReadMs = (timings.installedReadMs ?? 0) + durationMs;
    };
    const readInstalled = (index?: ComparisonArchive) =>
      measure("installedTreeMs", async () => {
        const evidence = await readInstalledEvidenceAsync(
          target.path,
          input.log,
          true,
          input.signal,
          index,
          index && { confirmedFingerprint: input.confirmedFilesFingerprint },
          input.captureZipRevision || undefined,
        );
        recordInstalledRead(evidence.fileReadMs);
        return evidence;
      });
    let index = producerIndex
      ? await getIndex(
          !input.confirmedFilesFingerprint &&
            fs.lstatSync(target.path, { throwIfNoEntry: false })?.isDirectory() === true,
        )
      : undefined;
    let installed = await readInstalled(index);
    const empty = filesFingerprint([]);
    if (
      !index &&
      producerIndex &&
      input.confirmedFilesFingerprint &&
      installed.filesFingerprint &&
      installed.filesFingerprint !== empty &&
      installed.filesFingerprint !== input.confirmedFilesFingerprint
    ) {
      index = await getIndex(true);
      if (index) {
        target.verify();
        installed = await readInstalled(index);
      }
    }
    const { filesFingerprint: fingerprint, matches, matchesReadOnly } = installed;
    input.signal?.throwIfAborted();
    const hasFiles = fingerprint && fingerprint !== empty;
    if (hasFiles && (matches || fingerprint === input.confirmedFilesFingerprint)) {
      target.verify();
      return { ...archive, filesFingerprint: fingerprint, changed: false };
    }
    // Extract beside the destination so both directories use the same filename rules.
    let staging: ReturnType<typeof ownedTypesDirectory>;
    try {
      staging = ownedTypesDirectory(fs.mkdtempSync(path.join(verifiedParent(target), ".install-")));
    } catch (error) {
      if (!hasFiles || !isRecord(error) || (error.code !== "EACCES" && error.code !== "EROFS"))
        throw error;
      if (index) {
        target.verify();
        if (!matchesReadOnly) throw error;
        return { ...archive, filesFingerprint: fingerprint, changed: false };
      }
      const compared = await measure("archiveCheckMs", async () => {
        const archive = archiveChecks?.indexArchive
          ? await archiveChecks.indexArchive(bytes, zipHash, input.log)
          : await runEvidenceTask<ComparisonArchive>(
              { kind: "archive-comparison", bytes },
              input.log,
              input.signal,
            );
        if (archive)
          return compareArchive(
            { destination: target.path, signal: input.signal },
            { zipHash, archive },
            input.log,
            input.captureZipRevision && timings ? recordInstalledRead : undefined,
          );
      }).catch(() => undefined);
      input.signal?.throwIfAborted();
      target.verify();
      if (!compared?.matches) throw error;
      return { ...archive, filesFingerprint: compared.filesFingerprint, changed: false };
    }
    const verifyStaging = () => {
      target.verify();
      verifyOwnedTypesDirectory(staging);
    };
    let archiveFingerprint: string;
    let published = false;
    try {
      archiveFingerprint = await measure("archiveCheckMs", () =>
        stageArchiveAsync(bytes, input.appDir, staging, input.signal),
      );
      input.signal?.throwIfAborted();
      verifyStaging();
      if (!hasFiles || fingerprint !== archiveFingerprint) {
        await measure("archiveWriteMs", async () => {
          const backup = publishTypesDirectory(target, staging.folder, () => {
            input.beforeReplace?.();
            input.signal?.throwIfAborted();
            verifyStaging();
          });
          published = true;
          if (backup) await removeInstallDirectory(target.verify, backup, input.log);
        });
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      throw unzipError(error);
    } finally {
      if (!published) await removeInstallDirectory(verifyStaging, staging.folder, input.log);
    }
    if (!published) input.signal?.throwIfAborted();
    return { ...archive, filesFingerprint: archiveFingerprint, changed: published };
  });
}

function installTarget({ appDir, destination }: Pick<InstallTypesInput, "appDir" | "destination">) {
  const consumer = fs.realpathSync.native(appDir);
  const absolute = path.resolve(destination);
  const parent = path.dirname(absolute);
  const resolveParent = () => resolveTypesPath(appDir, parent);
  const directory = resolveParent();
  const changed = () => typesPathEscape("types destination changed during installation");
  const directoryId = (folder: string) => {
    const stat = fs.statSync(folder, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : undefined;
  };
  let original = directoryId(directory);
  let anchor = directory;
  let anchorId = original;
  while (anchorId === undefined) {
    if (path.relative(consumer, anchor) === "") throw changed();
    anchor = path.dirname(anchor);
    anchorId = directoryId(anchor);
  }
  return {
    path: path.join(directory, path.basename(absolute)),
    verify() {
      if (
        fs.realpathSync.native(appDir) !== consumer ||
        resolveParent() !== directory ||
        directoryId(anchor) !== anchorId
      )
        throw changed();
      const current = anchor === directory ? anchorId : directoryId(directory);
      if (original !== undefined && current !== original) throw changed();
      original ??= current;
    },
  };
}

function verifiedParent(target: ReturnType<typeof installTarget>): string {
  const parent = path.dirname(target.path);
  target.verify();
  fs.mkdirSync(parent, { recursive: true });
  target.verify();
  return parent;
}

function publishTypesDirectory(
  target: ReturnType<typeof installTarget>,
  staging: string,
  beforeReplace?: () => void,
): string | undefined {
  const destination = target.path;
  const backup = `${destination}.backup-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let parked = false;
  target.verify();
  beforeReplace?.();
  target.verify();
  try {
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
      fs.renameSync(destination, backup);
      parked = true;
    }
    fs.renameSync(staging, destination);
  } catch (error) {
    target.verify();
    if (
      parked &&
      !fs.lstatSync(destination, { throwIfNoEntry: false }) &&
      fs.lstatSync(backup, { throwIfNoEntry: false })
    )
      fs.renameSync(backup, destination);
    throw error;
  }
  return parked ? backup : undefined;
}

async function removeInstallDirectory(verify: () => void, folder: string, log?: LogContext) {
  try {
    verify();
    await rm(folder, { recursive: true, force: true });
  } catch (error) {
    reportCleanupFailure(log, folder, error);
  }
}

function reportCleanupFailure(log: LogContext | undefined, folder: string, error: unknown): void {
  log?.event("warn", "types.install.cleanup.failed", { path: folder, ...safeError(error) });
}

// A custom command is not trusted: compare the directory to the zip and do not delete it on failure.
export function confirmInstalledArchive(input: InstallTypesInput): Promise<InstallTypesResult> {
  return destinationLock(path.resolve(input.destination), () => checkInstalledArchive(input));
}

async function checkInstalledArchive(input: InstallTypesInput): Promise<InstallTypesResult> {
  const result = await compareArchive(
    input,
    await readComparisonArchive(input, input.log ?? noLog),
    input.log,
  );
  if (!result.matches)
    throw new DiagnosticError("unzip: installed files do not match the archive", {
      stage: "destination",
      reason: "fingerprint-mismatch",
    });
  return { zipHash: result.zipHash, filesFingerprint: result.filesFingerprint };
}

// Verify an external install without changing the consumer's files.
export function compareInstalledArchive(input: InstallTypesInput): Promise<ArchiveComparison> {
  return createArchiveComparisonBatch()(input);
}

// Share outcomes for this refresh, including failures; archive bytes are released after each task.
export function createArchiveComparisonBatch(
  log: LogContext = noLog,
): typeof compareInstalledArchive {
  const archives = new Map<string, Promise<{ zipHash: string; archive: ComparisonArchive }>>();
  return (input) =>
    destinationLock(path.resolve(input.destination), async () => {
      const key = JSON.stringify([input.url, input.expectedZipHash ?? ""]);
      let archive = archives.get(key);
      if (!archive) {
        archive = readComparisonArchive(input, log);
        archives.set(key, archive);
      }
      return compareArchive(input, await archive, log);
    });
}

export async function publishedArchiveMatchesLocal(
  local: { zipPath: string; zipHash: string },
  published: { url: string; expectedZipHash: string },
  log: LogContext,
  signal?: AbortSignal,
): Promise<boolean> {
  const bytes = await readFile(local.zipPath, { signal });
  if (sha256(bytes) !== local.zipHash) throw new Error("Local ZIP changed since generation");
  const generated = await runEvidenceTask<ComparisonArchive>(
    { kind: "archive-comparison", bytes },
    log,
    signal,
  );
  const { archive } = await readComparisonArchive(
    { ...published, timeoutMs: HTTP_CHECK_TIMEOUT_MS, signal },
    log,
  );
  return generated.contentHash === archive.contentHash;
}

type ZipDownload = Pick<
  InstallTypesInput,
  "url" | "timeoutMs" | "fetchImpl" | "expectedZipHash" | "signal"
>;

async function readComparisonArchive(input: ZipDownload, log: LogContext) {
  const bytes = await loadZipBytes(input);
  const zipHash = verifyDownloadedZip(bytes, input.expectedZipHash);
  const archive = await runEvidenceTask<ComparisonArchive>(
    { kind: "archive-comparison", bytes },
    log,
    input.signal,
  );
  return { zipHash, archive };
}

async function compareArchive(
  input: Pick<InstallTypesInput, "destination" | "signal">,
  loaded: { zipHash: string; archive: ComparisonArchive },
  log: LogContext = noLog,
  recordInstalledRead?: (durationMs: number | undefined) => void,
): Promise<ArchiveComparison> {
  const destination = path.resolve(input.destination);
  if (!fs.existsSync(destination) || !fs.statSync(destination).isDirectory()) {
    throw new DiagnosticError("unzip: types directory is missing", {
      stage: "destination",
      reason: "directory-missing",
    });
  }
  const installed = await readInstalledEvidenceAsync(
    destination,
    log,
    true,
    input.signal,
    loaded.archive,
    undefined,
    recordInstalledRead && true,
  );
  recordInstalledRead?.(installed.fileReadMs);
  const fingerprint = installed.filesFingerprint;
  if (fingerprint === filesFingerprint([]))
    throw new DiagnosticError("unzip: types directory is empty", {
      stage: "destination",
      reason: "directory-empty",
    });
  if (!fingerprint) throw new Error("unzip: could not read types directory");
  return {
    zipHash: loaded.zipHash,
    filesFingerprint: fingerprint,
    matches: installed.matches === true,
  };
}

function verifyDownloadedZip(bytes: Buffer, expectedZipHash?: string): string {
  const zipHash = sha256(bytes);
  if (expectedZipHash && zipHash !== expectedZipHash)
    throw new DiagnosticError("unzip: archive changed since probe", {
      stage: "archive",
      reason: "fingerprint-mismatch",
    });
  return zipHash;
}

async function loadZipBytes(input: ZipDownload): Promise<Buffer> {
  input.signal?.throwIfAborted();
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetchImpl(input.url, { signal });
  } catch (error) {
    input.signal?.throwIfAborted();
    throw archiveNetworkError(error, signal, timeoutMs);
  }
  if (!response.ok) {
    discardHttpBody(response);
    throw new DiagnosticError(`network: status ${response.status} for ${input.url}`, {
      stage: "archive",
      reason: "http-status",
      status: response.status,
    });
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.from(await readLimitedBody(response));
  } catch (error) {
    input.signal?.throwIfAborted();
    throw archiveNetworkError(error, signal, timeoutMs);
  }
  if (!hasZipPrefix(buffer)) {
    throw new DiagnosticError("unzip: response is not a zip archive", {
      stage: "archive",
      reason: "invalid-zip",
    });
  }
  return buffer;
}

function archiveNetworkError(
  error: unknown,
  signal: AbortSignal,
  timeoutMs: number,
): DiagnosticError {
  return new DiagnosticError(
    `network: ${error instanceof Error ? error.message : error}`,
    {
      stage: "archive",
      reason: signal.aborted ? "timeout" : "network",
      timeoutMs: signal.aborted ? timeoutMs : undefined,
    },
    { cause: error },
  );
}
