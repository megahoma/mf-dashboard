import { fork } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  ARCHIVE_VERIFY_PHASES,
  ARCHIVE_VERIFY_PROFILE_EVENT,
  MAX_ENCODED_ARCHIVE_INDEX_LENGTH,
} from "../../../entities/federated-types/models/install.ts";
import { hashManifestZip } from "../../../entities/microfrontend/index.ts";
import { errorMessage } from "../../../shared/lib/errors.ts";
import { createSerialQueue } from "../../../shared/lib/queue.ts";
import { isRecord } from "../../../shared/lib/record.ts";
import { stopProcessTree } from "../../../shared/lib/shell.ts";
import { localManifestUrl } from "../../../shared/lib/urls.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { LocatedError } from "../../../shared/models/source-problem.ts";
import { REBUILD_TIMEOUT_MS } from "../config/command.ts";
import { REBUILD_HINT } from "../config/generate.ts";
import { TSPC_API_DECISIONS, TSPC_API_ENV } from "../models/compiler-inputs.ts";
import {
  DTS_PHASE_TIMINGS,
  emptyGenerationPhaseTimings,
  GENERATION_REGISTRY_ENV,
  type GeneratedZip,
  type GenerationInput,
  type GenerationMessage,
  type GenerationProcessTimings,
  type GenerationProgress,
  type GenerationReply,
  type GenerationRequest,
  type GenerationResult,
  type GenerationTimings,
  type LocalGenerationInput,
  type LocalGenerationResult,
  type PublicationDecision,
} from "../models/generate.ts";
import { isZipEmitFailure } from "../models/tspc-zip-emit.ts";
import { readDtsReadProfile } from "./dts-read-overlap.ts";
import {
  OUTPUT_RECOVERY_RECORD,
  outputRecoveryPrefix,
  claimPublication,
  discardOutputRecovery,
} from "./publication-lock.ts";
import { TS_PATCH_CACHE_EVENT } from "./ts-patch-cache.ts";

const oneGeneration = createSerialQueue();
const phaseNames = Object.keys(emptyGenerationPhaseTimings());

function isDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isGenerationMessage(value: unknown): value is GenerationMessage {
  if (!isRecord(value)) return false;
  const { kind, timings, activePhase, result, error } = value;
  if (kind === "mf-dashboard.input-timing") {
    const { phase, operation, startMs, endMs, succeeded } = value;
    return (
      typeof phase === "string" &&
      ["inputsMs", "inputCompilerMs", "inputHashMs", "inputRuntimeMs", "inputSdkConfigMs"].includes(
        phase,
      ) &&
      typeof operation === "string" &&
      /^[\w-]{1,48}$/.test(operation) &&
      isDuration(startMs) &&
      isDuration(endMs) &&
      endMs >= startMs &&
      typeof succeeded === "boolean" &&
      (value.failure === undefined ||
        (!succeeded && operation === "tspc-zip-check-emit" && isZipEmitFailure(value.failure)))
    );
  }
  if (kind === "mf-dashboard.tspc-api") {
    const { failure } = value;
    return (
      TSPC_API_DECISIONS.some((decision) => decision === value.decision) &&
      typeof value.settingEnabled === "boolean" &&
      typeof value.workerEnvPresent === "boolean" &&
      typeof value.workerEnabled === "boolean" &&
      (failure === undefined ||
        (isRecord(failure) &&
          (failure.kind === "timeout" ||
            failure.kind === "output-limit" ||
            (failure.kind === "exit-code" && Number.isSafeInteger(failure.exitCode)))))
    );
  }
  if (kind === "mf-dashboard.zip-verification") {
    const { profile } = value;
    return (
      isRecord(profile) &&
      typeof profile.indexRequested === "boolean" &&
      isDuration(profile.zipBytes) &&
      Object.entries(profile).every(
        ([key, value]) =>
          key === "indexRequested" ||
          (key === "indexBuilt" && typeof value === "boolean") ||
          (key === "indexSkipReason" &&
            (value === "file-count-limit" || value === "expanded-size-limit")) ||
          ((key === "zipBytes" ||
            key === "files" ||
            key === "indexBuildMs" ||
            ARCHIVE_VERIFY_PHASES.some((phase) => phase === key)) &&
            isDuration(value)),
      )
    );
  }
  if (kind === "mf-dashboard.ts-patch-cache") {
    const { profile } = value;
    return (
      isRecord(profile) &&
      typeof profile.action === "string" &&
      Object.entries(profile).every(
        ([key, value]) =>
          key === "action" ||
          ((key === "reason" || key === "cacheKey") &&
            typeof value === "string" &&
            value.length <= 64) ||
          (["bytes", "keyMs", "copyMs", "storeMs", "durationMs"].includes(key) &&
            isDuration(value)),
      )
    );
  }
  if (kind === "mf-dashboard.compiler-timing") return isDuration(value.compilerProcessMs);
  if (kind === "mf-dashboard.before-publish") return isDuration(value.requestId);
  if (kind === "mf-dashboard.publication-finished")
    return (
      (error === undefined || typeof error === "string") &&
      (value.keepRecovery === undefined || typeof value.keepRecovery === "boolean")
    );
  if (!isRecord(timings) || !phaseNames.every((phase) => isDuration(timings[phase]))) return false;
  if (kind === "mf-dashboard.generation-progress") {
    return (
      activePhase === undefined ||
      (typeof activePhase === "string" && phaseNames.includes(activePhase))
    );
  }
  if (kind !== "mf-dashboard.generation-reply") return false;
  if ("error" in value)
    return (
      typeof error === "string" &&
      (value.details === undefined || isRecord(value.details)) &&
      (value.problems === undefined || Array.isArray(value.problems))
    );
  if (!isRecord(result) || !isRecord(result.archive)) return false;
  const { zipPath, zipHash, archiveIndex, inputsFingerprint, current, cacheReason, cacheDetail } =
    result.archive;
  return (
    typeof zipPath === "string" &&
    typeof zipHash === "string" &&
    (archiveIndex === undefined ||
      (isRecord(archiveIndex) &&
        isDuration(archiveIndex.fileCount) &&
        archiveIndex.fileCount > 0 &&
        typeof archiveIndex.contentHash === "string" &&
        /^[0-9a-f]{64}$/.test(archiveIndex.contentHash) &&
        typeof archiveIndex.entryIndex === "string" &&
        archiveIndex.entryIndex.length > 0 &&
        archiveIndex.entryIndex.length <= MAX_ENCODED_ARCHIVE_INDEX_LENGTH &&
        archiveIndex.entryIndex.length % 4 === 0 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(archiveIndex.entryIndex))) &&
    (typeof inputsFingerprint === "string" || inputsFingerprint === null) &&
    typeof current === "boolean" &&
    (typeof cacheReason === "string" || cacheReason === undefined) &&
    (typeof cacheDetail === "string" || cacheDetail === undefined) &&
    (typeof result.port === "number" || result.port === null)
  );
}

export function generateLocalFederatedTypes(
  input: LocalGenerationInput,
  timeoutMs = REBUILD_TIMEOUT_MS,
  onFailureTimings?: (timings: GenerationTimings) => void,
  signal?: AbortSignal,
  beforePublish?: () => Promise<void>,
  archiveLog?: LogContext,
): Promise<LocalGenerationResult> {
  const queuedAt = performance.now();
  const run = async () => {
    const started = performance.now();
    const queueMs = Math.round(started - queuedAt);
    let phases: GenerationProcessTimings = emptyGenerationPhaseTimings();
    const timings = () => ({
      ...phases,
      queueMs,
      processMs: Math.round(performance.now() - started),
    });
    try {
      const { archive } = await runGenerationProcess(
        input,
        timeoutMs,
        (value) => (phases = value),
        signal,
        beforePublish,
        archiveLog,
      );
      return { ...archive, timings: timings() };
    } catch (error) {
      onFailureTimings?.(timings());
      throw error;
    }
  };
  return input.parallel ? run() : oneGeneration(run, signal);
}

function runGenerationProcess(
  input: GenerationRequest,
  timeoutMs: number,
  onTimings?: (timings: GenerationProcessTimings) => void,
  signal?: AbortSignal,
  beforePublish?: () => Promise<void>,
  archiveLog?: LogContext,
): Promise<GenerationResult> {
  const startedAt = performance.now();
  const tspcApiFlag = process.env[TSPC_API_ENV];
  let firstMessageAt: number | undefined;
  let replyReceivedAt: number | undefined;
  let workerExitMs: number | undefined;
  let cleanupStartedAt: number | undefined;
  let progress: GenerationProgress = { timings: emptyGenerationPhaseTimings() };
  let progressReceivedAt = 0;
  let reportedCompilerProcessMs: number | undefined;
  let timedOutAt: number | undefined;
  let safeToClean = true;
  const registry = mkdtempSync(path.join(tmpdir(), "mf-generation-"));
  let publicationFd: number | undefined;
  let captureDirectory: string | undefined;
  let keepRecovery = false;
  const cleanOutputs = async () => {
    cleanupStartedAt = performance.now();
    if (publicationFd !== undefined) closeSync(publicationFd);
    if (!safeToClean) return;
    try {
      const output = readFileSync(path.join(registry, "output"), { encoding: "utf8", flag: "r" });
      if (
        path.isAbsolute(output) &&
        path.basename(output) === `.mf-stage-${path.basename(registry)}`
      ) {
        if (!keepRecovery) {
          try {
            const recovery = readFileSync(path.join(registry, OUTPUT_RECOVERY_RECORD), "utf8");
            if (
              path.dirname(recovery) === path.dirname(output) &&
              recovery.startsWith(outputRecoveryPrefix(output))
            )
              discardOutputRecovery(recovery);
          } catch {
            // A missing or inaccessible recovery record does not block the command.
          }
        }
        await rm(output, { recursive: true, force: true, maxRetries: 2 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      try {
        await rm(registry, { recursive: true, force: true, maxRetries: 2 });
      } finally {
        if (captureDirectory)
          await rm(captureDirectory, { recursive: true, force: true, maxRetries: 2 });
      }
    }
  };
  return new Promise<GenerationResult>((resolve, reject) => {
    signal?.throwIfAborted();
    // Inherit an open descriptor so cancellation does not need to write a directory entry.
    const lock = (publicationFd = openSync(path.join(registry, "publication"), "wx+", 0o600));
    writeFileSync(lock, Buffer.alloc(2));
    const bundled = typeof __dirname === "string";
    const entry = bundled
      ? path.join(__dirname, "generate-process.js")
      : fileURLToPath(new URL("../generate-process.ts", import.meta.url));
    // The parent owns this directory so it can clean up even when the generator is killed.
    if (input.bundler !== "rslib")
      captureDirectory = mkdtempSync(path.join(tmpdir(), "mf-capture-"));
    // The SDK and project config use process.cwd() and process.env during generation.
    const child = fork(entry, [], {
      cwd: input.appDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", [GENERATION_REGISTRY_ENV]: registry },
      execArgv: bundled ? [] : undefined,
      stdio: ["ignore", "ignore", "ignore", "ipc", lock],
      detached: process.platform !== "win32",
    });
    let reply: GenerationReply | undefined;
    let lastPublicationDecision = 0;
    let verificationPending = false;
    let publicationApproved = false;
    let publicationFinished: { error?: string } | undefined;
    let deferredStop: { reason: unknown } | undefined;
    const clean = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    const terminate = (reason: unknown) => {
      deferredStop = undefined;
      void stopProcessTree(child.pid).then(
        () => reject(reason),
        (cause: unknown) => {
          safeToClean = false;
          reject(new Error("Could not stop type generator process tree", { cause }));
        },
      );
    };
    const preventPublication = () => {
      try {
        if (!claimPublication(lock, "cancel")) return false;
        keepRecovery = false;
        return true;
      } catch {
        // If the descriptor fails, the worker may already be replacing the files.
        return false;
      }
    };
    const stop = (reason: unknown) => {
      if (timedOutAt !== undefined) return;
      timedOutAt = performance.now();
      clean();
      if (publicationApproved && !publicationFinished && !preventPublication()) {
        deferredStop = { reason };
        return;
      }
      terminate(publicationFinished?.error ? new Error(publicationFinished.error) : reason);
    };
    const cancel = () => stop(signal?.reason);
    const timer = setTimeout(() => {
      stop(
        new DiagnosticError(`Type generation timed out after ${timeoutMs} ms`, {
          stage: "generation",
          reason: "timeout",
          timeoutMs,
        }),
      );
    }, timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    const sendDecision = (requestId: number, error?: string) => {
      verificationPending = false;
      if (timedOutAt !== undefined || reply || !child.connected) return;
      lastPublicationDecision = requestId;
      publicationApproved = error === undefined;
      keepRecovery = publicationApproved;
      child.send(
        { kind: "mf-dashboard.publish-decision", requestId, error } satisfies PublicationDecision,
        (failure) => {
          if (failure && child.connected) child.disconnect();
        },
      );
    };
    child.on("message", (message: unknown) => {
      if (reply || !isGenerationMessage(message)) return;
      if (message.kind === "mf-dashboard.compiler-timing") {
        reportedCompilerProcessMs = Math.max(
          reportedCompilerProcessMs ?? 0,
          message.compilerProcessMs,
        );
        return;
      }
      if (timedOutAt !== undefined && !deferredStop) return;
      firstMessageAt ??= performance.now();
      if (message.kind === "mf-dashboard.input-timing") {
        const { phase, operation, startMs, endMs, succeeded } = message;
        archiveLog?.event("debug", "types.rebuild.input-timing", {
          phase,
          step: operation,
          startMs,
          endMs,
          durationMs: endMs - startMs,
          succeeded,
          ...message.failure,
        });
      } else if (message.kind === "mf-dashboard.zip-verification") {
        archiveLog?.event("debug", ARCHIVE_VERIFY_PROFILE_EVENT, message.profile);
      } else if (message.kind === "mf-dashboard.ts-patch-cache") {
        archiveLog?.event("debug", TS_PATCH_CACHE_EVENT, message.profile);
      } else if (message.kind === "mf-dashboard.tspc-api") {
        const { failure } = message;
        archiveLog?.event("debug", "types.rebuild.tspc-api", {
          settingEnabled: message.settingEnabled,
          decision: message.decision,
          hostEnvPresent: tspcApiFlag !== undefined,
          hostEnabled: tspcApiFlag === "true",
          workerEnvPresent: message.workerEnvPresent,
          workerEnabled: message.workerEnabled,
          processFailure: failure?.kind,
          exitCode: failure?.kind === "exit-code" ? failure.exitCode : undefined,
        });
      } else if (message.kind === "mf-dashboard.before-publish") {
        const { requestId } = message;
        if (verificationPending || publicationFinished || requestId !== lastPublicationDecision + 1)
          return;
        verificationPending = true;
        void Promise.resolve()
          .then(beforePublish)
          .then(
            () => sendDecision(requestId),
            (error: unknown) => sendDecision(requestId, errorMessage(error)),
          );
      } else if (message.kind === "mf-dashboard.publication-finished") {
        publicationFinished = message;
        keepRecovery = message.keepRecovery === true;
        if (deferredStop) terminate(message.error ? new Error(message.error) : deferredStop.reason);
      } else if (message.kind === "mf-dashboard.generation-progress") {
        if (timedOutAt !== undefined) return;
        progressReceivedAt = performance.now();
        progress = message;
      } else {
        replyReceivedAt = performance.now();
        reply = message;
        if (publicationApproved && !publicationFinished) preventPublication();
        progress = { timings: message.timings };
      }
    });
    child.once("error", (error) => {
      clean();
      if (timedOutAt === undefined || deferredStop) reject(error);
    });
    child.once("close", (code, signal) => {
      if (replyReceivedAt !== undefined)
        workerExitMs = Math.round(performance.now() - replyReceivedAt);
      clean();
      if (timedOutAt !== undefined && !deferredStop) return;
      if (reply && "error" in reply) {
        if (reply.problems?.length) reject(new LocatedError(reply.error, reply.problems));
        else
          reject(
            reply.details
              ? new DiagnosticError(reply.error, reply.details)
              : new Error(reply.error),
          );
      } else if (code === 0 && reply) {
        if (deferredStop) reject(deferredStop.reason);
        else {
          const profile = input.profileReadOverlap && readDtsReadProfile(reply.dtsReadProfile);
          if (profile) reply.result.archive.dtsReadProfile = profile;
          resolve(reply.result);
        }
      } else reject(new Error(`Type generator exited (${signal ?? code})`));
    });
    child.send({ ...input, captureDirectory, profileGeneration: archiveLog && true }, (error) => {
      if (error && timedOutAt === undefined) {
        clean();
        child.kill();
        reject(error);
      }
    });
  })
    .then(
      async (result) => {
        await cleanOutputs();
        return result;
      },
      async (error: unknown) => {
        // Keep the generator failure if cleanup also fails.
        await cleanOutputs().catch(() => undefined);
        throw error;
      },
    )
    .finally(() => {
      if (!onTimings) return;
      const {
        prepareMs,
        inputsMs,
        compileMs,
        compilerProcessMs: completedCompilerProcessMs,
        zipMs,
        zipPrepareMs,
        zipPublishMs,
        inputCompilerMs,
        inputHashMs,
        inputRuntimeMs,
        inputSdkConfigMs,
        stagedCleanupMs,
      } = progress.timings;
      const compilerProcessMs = isDuration(completedCompilerProcessMs)
        ? completedCompilerProcessMs
        : reportedCompilerProcessMs;
      const timings: GenerationProcessTimings = {
        prepareMs,
        inputsMs,
        compileMs,
        zipMs,
        ...(isDuration(compilerProcessMs) && { compilerProcessMs }),
        ...(isDuration(zipPrepareMs) && { zipPrepareMs }),
        ...(isDuration(zipPublishMs) && { zipPublishMs }),
        ...(isDuration(inputCompilerMs) && { inputCompilerMs }),
        ...(isDuration(inputHashMs) && { inputHashMs }),
        ...(isDuration(inputRuntimeMs) && { inputRuntimeMs }),
        ...(isDuration(inputSdkConfigMs) && { inputSdkConfigMs }),
        ...(isDuration(stagedCleanupMs) && { stagedCleanupMs }),
        workerStartupMs:
          firstMessageAt === undefined ? undefined : Math.round(firstMessageAt - startedAt),
        workerExitMs,
        outputCleanupMs:
          cleanupStartedAt === undefined
            ? undefined
            : Math.round(performance.now() - cleanupStartedAt),
      };
      const { activePhase } = progress;
      for (const phase of DTS_PHASE_TIMINGS) {
        const duration = progress.timings[phase];
        if (isDuration(duration)) timings[phase] = duration;
      }
      if (activePhase) {
        const elapsed = Math.round(
          (timedOutAt ?? cleanupStartedAt ?? performance.now()) - progressReceivedAt,
        );
        timings[activePhase] = (timings[activePhase] ?? 0) + elapsed;
      }
      onTimings(timings);
    });
}

export function generateFederatedTypes(
  input: GenerationInput & { port: number | null; manifestPath: string },
  signal?: AbortSignal,
  beforePublish?: () => Promise<void>,
  archiveLog?: LogContext,
): Promise<GeneratedZip> {
  return oneGeneration(async () => {
    const { archive, port: configuredPort } = await runGenerationProcess(
      input,
      REBUILD_TIMEOUT_MS,
      undefined,
      signal,
      beforePublish,
      archiveLog,
    );
    const { zipPath, zipHash } = archive;
    const port = input.port ?? configuredPort;
    if (port == null)
      throw new Error(`generated zip is not published by a manifest. ${REBUILD_HINT}`);
    const zipUrl = await assertPublished({
      appDir: input.appDir,
      hostName: input.name,
      remoteName: input.name,
      alias: input.name,
      port,
      manifestPath: input.manifestPath,
      zipHash,
      signal,
    });
    return { zipPath, zipHash, zipUrl };
  }, signal);
}

export async function assertPublished(input: {
  appDir: string;
  hostName: string;
  remoteName: string;
  alias: string;
  port: number;
  manifestPath: string;
  zipHash: string;
  signal?: AbortSignal;
}): Promise<string> {
  const published = await hashManifestZip({
    appDir: input.appDir,
    hostName: input.hostName,
    remoteName: input.remoteName,
    alias: input.alias,
    manifestUrl: localManifestUrl(input.port, input.manifestPath),
    signal: input.signal,
  });
  if (published.zipHash !== input.zipHash)
    throw new Error("published zip does not match the generated archive");
  return published.zipUrl;
}
