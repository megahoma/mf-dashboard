import path from "node:path";
import { Worker } from "node:worker_threads";
import { noLog } from "../../../shared/config/logging.ts";
import { logDuration } from "../../../shared/lib/logging.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import { LocatedError } from "../../../shared/models/source-problem.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import type {
  EvidenceReply,
  EvidenceRequest,
  EvidenceTask,
  Pending,
} from "../models/evidence-worker-client.ts";
import type {
  ComparisonArchive,
  EncodedArchiveIndex,
  SdkDeclarationCheck,
} from "../models/install.ts";
import type { InstalledEvidence } from "../models/observe.ts";
import type { SourceIdentity } from "../models/sources.ts";
import type { OwnedTypesDirectory } from "./destination.ts";

let worker: Worker | undefined;

let active: Pending | undefined;

const pending: Pending[] = [];

function workerLocation(): string | URL {
  // The extension bundle and its worker are siblings. Tests run the TS entry directly.
  return typeof __dirname === "string"
    ? path.join(__dirname, "evidence-worker.js")
    : new URL("../evidence-worker.ts", import.meta.url);
}

function evidenceError({ message, details, problems, code }: NonNullable<EvidenceReply["error"]>) {
  const error = problems?.length
    ? new LocatedError(message, problems)
    : details
      ? new DiagnosticError(message, details)
      : new Error(message);
  if (code) Object.assign(error, { code });
  return error;
}

function fail(error: Error): void {
  const failed = worker;
  worker = undefined;
  active?.reject(error);
  active = undefined;
  for (const item of pending.splice(0)) item.reject(error);
  void failed?.terminate();
}

function drain(): void {
  if (active || !pending.length) return;
  if (!worker) {
    const current = new Worker(workerLocation());
    worker = current;
    current.on("message", (reply: EvidenceReply) => {
      if (worker !== current || !active) return;
      const item = active;
      active = undefined;
      for (const entry of reply.events) item.log.event(entry.level, entry.event, entry.fields);
      logDuration(item.log, "evidence.task.finished", item.startedAt, {
        task: item.task.kind,
        path:
          "folder" in item.task
            ? item.task.folder
            : "destination" in item.task
              ? item.task.destination
              : item.task.kind === "archive"
                ? item.task.appDir
                : undefined,
        queueMs: item.startedAt - item.queuedAt,
        failed: reply.error != null,
      });
      if (reply.error) item.reject(evidenceError(reply.error));
      else item.resolve(reply.value);
      current.unref();
      drain();
    });
    current.on("error", (error) => {
      if (worker === current) fail(error instanceof Error ? error : new Error(String(error)));
    });
    current.on("exit", (code) => {
      if (worker === current) fail(new Error(`Evidence worker exited (${code})`));
    });
  }
  active = pending.shift()!;
  active.startedAt = Date.now();
  worker.ref();
  worker.postMessage({
    ...active.task,
    debug: active.log.enabled?.("debug") !== false,
  } satisfies EvidenceRequest);
}

export function runEvidenceTask<T>(
  task: EvidenceTask,
  log: LogContext = noLog,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const item: Pending = {
      task,
      log,
      queuedAt: Date.now(),
      startedAt: 0,
      resolve: (value) => {
        signal?.removeEventListener("abort", cancel);
        resolve(value as T);
      },
      reject: (error) => {
        signal?.removeEventListener("abort", cancel);
        reject(error);
      },
    };
    const cancel = () => {
      const index = pending.indexOf(item);
      if (index !== -1) pending.splice(index, 1);
      // An active read can finish on the shared worker without delaying the caller.
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    pending.push(item);
    try {
      drain();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function disposeEvidenceWorker(): void {
  fail(new Error("Evidence worker disposed"));
}

export function sourceIdentityAsync(
  folder: string,
  tsconfig: string | null,
  typesFolder: string,
  log: LogContext = noLog,
  signal?: AbortSignal,
  fresh = false,
): Promise<SourceIdentity> {
  return runEvidenceTask({ kind: "sources", folder, tsconfig, typesFolder, fresh }, log, signal);
}

export function sourceContainsAsync(
  folder: string,
  tsconfig: string | null,
  typesFolder: string,
  file: string,
): Promise<boolean> {
  return runEvidenceTask({ kind: "contains", folder, tsconfig, typesFolder, file });
}

export function sourceIdentityForFileAsync(
  folder: string,
  tsconfig: string | null,
  typesFolder: string,
  file: string,
  log: LogContext = noLog,
): Promise<SourceIdentity | null> {
  return runEvidenceTask({ kind: "sources-for-file", folder, tsconfig, typesFolder, file }, log);
}

export function readInstalledEvidenceAsync(
  destination: string | null,
  log: LogContext = noLog,
  fresh = false,
  signal?: AbortSignal,
  archive?: ComparisonArchive,
  local?: { confirmedFingerprint?: string },
  measureReads?: true,
): Promise<InstalledEvidence & { matches?: boolean; matchesReadOnly?: boolean }> {
  return runEvidenceTask(
    { kind: "installed", destination, fresh, archive, local, measureReads },
    log,
    signal,
  );
}

export function readInstalledEvidenceForRetryAsync(
  destination: string,
  log: LogContext,
  signal?: AbortSignal,
): Promise<InstalledEvidence> {
  return runEvidenceTask({ kind: "installed-retry", destination }, log, signal);
}

export function verifyGeneratedArchiveAsync(
  bytes: Uint8Array,
  appDir: string,
  buildIndex?: true,
  log?: LogContext,
  signal?: AbortSignal,
  profileVerification?: true,
  sdkCheck?: SdkDeclarationCheck,
): Promise<EncodedArchiveIndex | undefined> {
  return runEvidenceTask(
    { kind: "archive", bytes, appDir, buildIndex, profileVerification, sdkCheck },
    log,
    signal,
  );
}

export function stageArchiveAsync(
  bytes: Uint8Array,
  appDir: string,
  staging: OwnedTypesDirectory,
  signal?: AbortSignal,
  bounded?: true,
): Promise<string> {
  return runIsolatedEvidenceTask({ kind: "archive", bytes, appDir, staging, bounded }, signal);
}

export async function indexLocalArchiveAsync(
  bytes: Uint8Array,
  log: LogContext = noLog,
  signal?: AbortSignal,
): Promise<ComparisonArchive> {
  const started = Date.now();
  let failed = true;
  try {
    const index = await runIsolatedEvidenceTask<ComparisonArchive>(
      { kind: "archive-comparison", bytes },
      signal,
    );
    failed = false;
    return index;
  } finally {
    logDuration(log, "evidence.task.finished", started, {
      task: "archive-comparison",
      queueMs: 0,
      failed,
    });
  }
}

async function runIsolatedEvidenceTask<T>(task: EvidenceTask, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  // Wait for any staging writes to stop before the caller cleans up.
  const current = new Worker(workerLocation());
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      current.once("error", reject);
      current.once("exit", (code) => reject(new Error(`Archive worker exited (${code})`)));
      current.once("message", (reply: EvidenceReply) => {
        if (reply.error) reject(evidenceError(reply.error));
        else resolve(reply.value as T);
      });
      current.postMessage(task);
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    await current.terminate();
  }
}
