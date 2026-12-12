import { lstatSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  EMPTY_TYPES_FINGERPRINT,
  createLocalTypesInstallBatch,
  readInstalledEvidenceAsync,
  readInstalledEvidenceForRetryAsync,
  sourceIdentityAsync,
  type LocalTypesInstallTimings,
} from "../../../entities/federated-types/index.ts";
import {
  readModeEnv,
  remoteLink,
  type LocalApp,
  type RemoteLink,
} from "../../../entities/microfrontend/index.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { errorMessage } from "../../../shared/lib/errors.ts";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { resolveLogFields, safeError } from "../../../shared/lib/logging.ts";
import { readZipSnapshot } from "../../../shared/lib/zip.ts";
import { DiagnosticError, diagnosticFields } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { LocatedError } from "../../../shared/models/source-problem.ts";
import { dependencyTypesTarget, installRemoteTypes } from "../../refetch-types/index.ts";
import {
  createRebuildAllReport,
  type RebuildAllContext,
  type RebuildAllReport,
  type RebuildAppStatus,
} from "../models/all.ts";
import type { CacheBypass, CacheInputFailure, CacheReason } from "../models/compiler-inputs.ts";
import {
  DTS_PHASE_TIMINGS,
  emptyGenerationPhaseTimings,
  type GenerationPhaseTimings,
  type GenerationTimings,
  type LocalGeneratedZip,
  type LocalGenerationInput,
  type LocalGenerationResult,
  type MeasureGenerationPhase,
} from "../models/generate.ts";
import { runRebuildCommand } from "./command.ts";
import { usesTsPatch } from "./compiler-inputs.ts";
import { createDtsReadOverlap } from "./dts-read-overlap.ts";
import { generateLocalFederatedTypes } from "./generate.mts";
import { generatedZip, zipRevision } from "./generated-zip.ts";
import { inputsFingerprint, rebuildConfigFingerprint } from "./inputs-fingerprint.ts";
import { workspaceTypesPlan } from "./workspace-plan.ts";

const operations = { generateLocalFederatedTypes, runRebuildCommand, installRemoteTypes };
const CHANGED_CONFIG = "Sources or build configuration changed during type generation";
const slowInstalledCheckMs = 1000;

function manifestUnavailable(error: unknown): boolean {
  if (!(error instanceof DiagnosticError) || error.details.stage !== "manifest") return false;
  const { reason, status } = error.details;
  return (
    reason === "network" ||
    reason === "timeout" ||
    reason === "invalid-json" ||
    reason === "missing-types-metadata" ||
    (reason === "http-status" && status !== undefined && (status === 404 || status >= 500))
  );
}

export async function rebuildAllTypes(
  context: RebuildAllContext,
  io: typeof operations = operations,
): Promise<RebuildAllReport> {
  const { signal } = context;
  signal?.throwIfAborted();
  const planStarted = Date.now();
  const { order, candidates, cycles, conflicts, apps } = workspaceTypesPlan(
    context.apps,
    context.target,
  );
  const planned = new Set(order.map(({ app }) => app.name));
  context.status?.(
    apps
      .filter(({ name }) => !conflicts.has(name))
      .map(({ name, settingsKey }) => ({
        app: name,
        settingsKey,
        status: planned.has(name) ? "queued" : "not-applicable",
      })),
  );
  const { confirmations } = context;
  const log = context.log ?? noLog;
  const readOverlap =
    !context.target && log.enabled?.("debug") ? createDtsReadOverlap() : undefined;
  const report = context.report ?? createRebuildAllReport();
  const localConsumers = new Map<string, number>();
  const counted = new Set<string>();
  const addConsumer = (producer: string) =>
    localConsumers.set(producer, (localConsumers.get(producer) ?? 0) + 1);
  const isShared = (producer: string) => (localConsumers.get(producer) ?? 0) > 1;
  const countRequiredLinks = (name: string) => {
    if (counted.has(name) || cycles.has(name)) return;
    const node = candidates.get(name);
    if (!node) return;
    counted.add(name);
    for (const { producer } of node.links) if (producer !== undefined) addConsumer(producer);
    for (const dependency of node.dependencies) countRequiredLinks(dependency);
  };
  for (const { app } of order) countRequiredLinks(app.name);
  const activeFallbacks = new Set<(typeof order)[number]["links"][number]>();
  const installLocalTypesArchive = createLocalTypesInstallBatch(signal, confirmations);
  const reportedConflicts = new Set<string>();
  const reportConflict = (name: string) => {
    const duplicates = conflicts.get(name);
    if (!duplicates || reportedConflicts.has(name)) return;
    reportedConflicts.add(name);
    const updates = duplicates.map((app) => ({
      app: name,
      settingsKey: app.settingsKey ?? app.folder,
      status: "skipped" as const,
      reason: `Duplicate Module Federation name: ${name} (${app.configFile})`,
    }));
    report.skipped.push(
      ...updates.map(({ settingsKey, reason }) => ({ app: settingsKey, reason })),
    );
    context.status?.(updates);
  };
  for (const { name } of apps) reportConflict(name);
  const localNames = new Set(
    context.apps.filter((app) => app.generateTypes && app.port != null).map((app) => app.name),
  );
  type ProducerZip = LocalGeneratedZip & { appDir: string; checkOnDemand?: true };
  const zips = new Map<string, ProducerZip>();
  const configSnapshots = new Map<LocalApp, string>();
  const configErrors = new Map<LocalApp, unknown>();
  for (const { app } of candidates.values()) {
    if (app.configInputs?.length || app.configDependencies?.length) {
      try {
        configSnapshots.set(
          app,
          app.rebuildConfigStamp ?? rebuildConfigFingerprint(app, undefined, true),
        );
      } catch (error) {
        configErrors.set(app, error);
      }
    }
  }
  const verifyConfig = async (app: LocalApp) => {
    const snapshot = configSnapshots.get(app);
    if (!snapshot) return;
    const current = await (context.rebuildConfigStamp?.(app) ?? rebuildConfigFingerprint(app));
    if (snapshot !== current) throw new Error(CHANGED_CONFIG);
  };
  let dirty = false;
  const { concurrency, serialReason } = buildConcurrency(context, order);
  const experimentalTsPatchCache = context.experimentalTsPatchCache === true;
  const experimentalTspcApi = context.experimentalTspcApi === true;
  let tsPatchCacheRoot: string | undefined;
  const buildsStarted = performance.now();
  log.event("info", "types.rebuild.all.plan", {
    apps: order.length,
    cycles: cycles.size,
    conflicts: reportedConflicts.size,
    durationMs: Date.now() - planStarted,
    target: context.target,
    concurrency,
    requestedConcurrency: context.buildConcurrency ?? 1,
    serialReason,
    useBuildCache: context.useBuildCache !== false,
    experimentalTsPatchCache,
    experimentalTspcApi,
  });
  const started = new Set<string>();
  let nextIndex = 0;
  async function build(name: string): Promise<void> {
    signal?.throwIfAborted();
    // An active ancestor has no ZIP yet. Treat that edge as unavailable without waiting on it.
    if (started.has(name)) return;
    started.add(name);
    const node = candidates.get(name);
    if (!node) {
      reportConflict(name);
      return;
    }
    const { app, dependencies } = node;
    if (!planned.has(name)) {
      planned.add(name);
      context.status?.([{ app: name, settingsKey: app.settingsKey, status: "queued" }]);
    }
    if (!cycles.has(name)) for (const dependency of dependencies) await build(dependency);
    const retry = await buildReady(node);
    if (retry) await buildReady(node, false, retry);
  }

  type PreparedDependencies = {
    dependencyHashes: Record<string, string>;
    inputsByLink: Map<(typeof order)[number]["links"][number], [string, string, string]>;
    installedInputs: Map<string, { alias: string; fingerprint: string; slowCheck?: true }>;
    localArchives: Map<string, { zipHash: string; revision: string | null }>;
  };

  type BuildRetry = {
    index: number;
    installedAliases: string[];
    preparedDependencies: PreparedDependencies;
    durationMs: number;
    phases: {
      installLocalMs: number;
      installRemoteMs: number;
      prepareMs: number;
      generateMs: number;
      verifyMs: number;
      verifyBeforePublishMs: number;
      verifyAfterGenerationMs: number;
    };
    generationTimings?: GenerationTimings;
  };

  async function buildReady(
    node: (typeof order)[number],
    parallel = false,
    retry?: BuildRetry,
    exclusiveSlot?: true,
  ): Promise<BuildRetry | void> {
    signal?.throwIfAborted();
    const { app, generate, links, dependencies } = node;
    const isolated =
      parallel ||
      (!retry &&
        tsPatchCacheRoot !== undefined &&
        usesTsPatch({ compilerInstance: app.compilerInstance ?? undefined }));
    const index = retry?.index ?? nextIndex++;
    const total = planned.size;
    const installedAliases = retry?.installedAliases ?? [];
    if (!retry) context.progress?.(app.name, index, total);
    const appStarted = Date.now();
    const buildDuration = () => (retry?.durationMs ?? 0) + (Date.now() - appStarted);
    const phases = retry?.phases ?? {
      installLocalMs: 0,
      installRemoteMs: 0,
      prepareMs: 0,
      generateMs: 0,
      verifyMs: 0,
      verifyBeforePublishMs: 0,
      verifyAfterGenerationMs: 0,
    };
    let outcome: RebuildAppStatus["status"] | undefined = "failed";
    let generationTimings = retry?.generationTimings;
    let commandTimings: GenerationPhaseTimings | undefined;
    let cacheReason: CacheReason | undefined;
    let cacheDetail: CacheInputFailure | undefined;
    let changedDependencies: string | undefined;
    let generationAttempted = false;
    const preparedDependencies: PreparedDependencies = retry?.preparedDependencies ?? {
      dependencyHashes: Object.create(null),
      inputsByLink: new Map(),
      installedInputs: new Map(),
      localArchives: new Map(),
    };
    const recordGenerationTimings = (timings?: GenerationTimings) => {
      if (!timings) return;
      const previous = generationTimings;
      const sumOptional = (first?: number, second?: number) =>
        first === undefined ? second : first + (second ?? 0);
      generationTimings = previous
        ? {
            prepareMs: previous.prepareMs + timings.prepareMs,
            inputsMs: previous.inputsMs + timings.inputsMs,
            inputCompilerMs: (previous.inputCompilerMs ?? 0) + (timings.inputCompilerMs ?? 0),
            inputHashMs: (previous.inputHashMs ?? 0) + (timings.inputHashMs ?? 0),
            inputRuntimeMs: (previous.inputRuntimeMs ?? 0) + (timings.inputRuntimeMs ?? 0),
            inputSdkConfigMs: sumOptional(previous.inputSdkConfigMs, timings.inputSdkConfigMs),
            compileMs: previous.compileMs + timings.compileMs,
            compilerProcessMs: sumOptional(previous.compilerProcessMs, timings.compilerProcessMs),
            zipMs: previous.zipMs + timings.zipMs,
            zipPrepareMs: sumOptional(previous.zipPrepareMs, timings.zipPrepareMs),
            zipPublishMs: sumOptional(previous.zipPublishMs, timings.zipPublishMs),
            stagedCleanupMs: (previous.stagedCleanupMs ?? 0) + (timings.stagedCleanupMs ?? 0),
            workerStartupMs: (previous.workerStartupMs ?? 0) + (timings.workerStartupMs ?? 0),
            workerExitMs: (previous.workerExitMs ?? 0) + (timings.workerExitMs ?? 0),
            outputCleanupMs: (previous.outputCleanupMs ?? 0) + (timings.outputCleanupMs ?? 0),
            queueMs: previous.queueMs + timings.queueMs,
            processMs: previous.processMs + timings.processMs,
          }
        : timings;
      if (previous) {
        for (const phase of DTS_PHASE_TIMINGS) {
          const duration = sumOptional(previous[phase], timings[phase]);
          if (duration !== undefined) generationTimings[phase] = duration;
        }
      }
    };
    const status = (
      state: RebuildAppStatus["status"],
      details?: Pick<
        RebuildAppStatus,
        "reason" | "problems" | "builtAt" | "reusedAt" | "cacheReason" | "cacheDetail"
      >,
    ) => {
      if (!context.status) return;
      const generation = generationTimings ?? commandTimings;
      context.status([
        {
          ...details,
          app: app.name,
          settingsKey: app.settingsKey,
          status: state,
          installed: [...installedAliases],
          ...(state !== "running" &&
            state !== "skipped" && {
              timings: {
                totalMs: buildDuration(),
                prepareMs: phases.prepareMs + (generation?.prepareMs ?? 0),
                dependencyTypesMs: phases.installLocalMs + phases.installRemoteMs,
                inputsMs: generation?.inputsMs,
                compileMs: generation?.compileMs,
                zipMs: generation?.zipMs,
                verifyMs: phases.verifyMs,
              },
            }),
        },
      ]);
    };
    const recordApp = () => {
      const generation = generationTimings ?? commandTimings;
      const compilerProcessMs = generation?.compilerProcessMs;
      log.event("info", "types.rebuild.all.app", {
        app: app.name,
        status: outcome,
        cacheReason,
        cacheDetail,
        changedDependencies,
        index: index + 1,
        total,
        durationMs: buildDuration(),
        ...phases,
        prepareGenerationMs: generation?.prepareMs,
        inputsMs: generation?.inputsMs,
        compileMs: generation?.compileMs,
        zipMs: generation?.zipMs,
        queueMs: generationTimings?.queueMs,
        processMs: generationTimings?.processMs,
        inputCompilerMs: generation?.inputCompilerMs,
        inputHashMs: generation?.inputHashMs,
        inputRuntimeMs: generation?.inputRuntimeMs,
        inputSdkConfigMs: generation?.inputSdkConfigMs,
        stagedCleanupMs: generation?.stagedCleanupMs,
        workerStartupMs: generationTimings?.workerStartupMs,
        workerExitMs: generationTimings?.workerExitMs,
        outputCleanupMs: generationTimings?.outputCleanupMs,
        compilerProcessMs,
        dtsPluginOtherMs:
          generation && compilerProcessMs !== undefined
            ? Math.max(0, generation.compileMs - compilerProcessMs)
            : undefined,
        ...Object.fromEntries(DTS_PHASE_TIMINGS.map((phase) => [phase, generation?.[phase]])),
        zipPrepareMs: generation?.zipPrepareMs,
        zipPublishMs: generation?.zipPublishMs,
      });
    };
    const missing = links.find(({ url, producer }) => url === null && producer === undefined);
    const blocked = dependencies.find((name) => !zips.has(name));
    const reason =
      cycles.get(app.name) ??
      (missing ? `Unresolved URL for ${missing.remote.alias}` : undefined) ??
      (blocked ? `Dependency ${blocked} could not be updated` : undefined);
    if (reason !== undefined) {
      report.skipped.push({ app: app.name, reason });
      status("skipped", { reason });
      log.event("warn", "types.rebuild.all.skipped", { app: app.name, reason });
      outcome = "skipped";
      recordApp();
      return;
    }
    try {
      status("running");
      if (configErrors.has(app)) throw configErrors.get(app);
      await measured(
        async () => verifyConfig(app),
        (durationMs) => (phases.prepareMs += durationMs),
      );
      const command = generate ? context.rebuildCommand.trim() : "";
      const override = command ? context.zipPathOverride(app)?.trim() : undefined;
      const customZipPath = command
        ? override
          ? path.resolve(app.folder, override)
          : (app.generatedZipPath ?? null)
        : null;
      if (command && customZipPath === null)
        throw new Error(
          "Set typesZipPath for the app because its types ZIP path could not be read from the config",
        );
      const { dependencyHashes, inputsByLink, installedInputs, localArchives } =
        preparedDependencies;
      const installedTypesLog = (
        alias: string,
        phase: "prepare" | "exclusive-retry" | "before-publish" | "after-generation",
      ): LogContext =>
        log.enabled?.("debug") === false
          ? log
          : {
              enabled: log.enabled?.bind(log),
              operation: log.operation.bind(log),
              event(level, event, fields) {
                log.event(
                  level,
                  event,
                  event.startsWith("fingerprint.types.")
                    ? { ...resolveLogFields(fields), app: app.name, alias, phase }
                    : fields,
                );
              },
            };
      for (const dependency of links) {
        const { remote, url, producer, fallback } = dependency;
        signal?.throwIfAborted();
        if (producer === undefined && !generate) continue;
        const link: RemoteLink = remoteLink(app.name, remote);
        const resolveTarget = () => dependencyTypesTarget(app, remote, context.apps);
        const destination = resolveTarget();
        const preparationLog = installedTypesLog(remote.alias, "prepare");
        const readEvidence = () =>
          readInstalledEvidenceAsync(destination, preparationLog, true, signal);
        const preparedInput = retry && inputsByLink.get(dependency);
        const evidence = preparedInput
          ? await measured(
              () => {
                const retryLog = installedTypesLog(remote.alias, "exclusive-retry");
                return installedInputs.get(destination)?.slowCheck
                  ? readInstalledEvidenceForRetryAsync(destination, retryLog, signal)
                  : readInstalledEvidenceAsync(destination, retryLog, true, signal);
              },
              (durationMs) => (phases.prepareMs += durationMs),
            )
          : undefined;
        if (evidence && preparedInput) {
          const { filesFingerprint } = evidence;
          if (filesFingerprint === preparedInput[2]) continue;
          if (
            filesFingerprint !== EMPTY_TYPES_FINGERPRINT &&
            (filesFingerprint || lstatSync(destination, { throwIfNoEntry: false }))
          )
            throw new Error(
              "Installed dependency types changed while waiting for exclusive generation",
            );
        }
        const previous = confirmations.install(link) ?? confirmations.installedAt(link);
        const sameRemote = previous?.remoteName === link.remoteName && previous.url === link.url;
        const recordInstall = () => {
          report.installed.push({ consumer: app.name, alias: remote.alias });
          installedAliases.push(remote.alias);
        };
        const installLocal = async (name: string, zip: ProducerZip) => {
          const installStarted = performance.now();
          const timings: LocalTypesInstallTimings = {};
          let installed: Awaited<ReturnType<typeof installLocalTypesArchive>> | undefined;
          let cancelled = false;
          try {
            installed = await installLocalTypesArchive(
              {
                zipPath: zip.zipPath,
                expectedZipHash: zip.zipHash,
                destination,
                appDir: app.folder,
                beforeReplace: resolveTarget,
                log: preparationLog,
                timings,
                captureZipRevision: isolated,
                confirmedFilesFingerprint:
                  sameRemote && previous.zipHash === zip.zipHash
                    ? previous.filesFingerprint
                    : undefined,
              },
              isShared(name),
              zip,
            );
            delete zip.archiveIndex;
            if (isolated)
              localArchives.set(zip.zipPath, {
                zipHash: installed.zipHash,
                revision: installed.zipRevision ?? null,
              });
          } catch (error) {
            cancelled = signal?.aborted === true && error === signal.reason;
            throw error;
          } finally {
            const durationMs = Math.round(performance.now() - installStarted);
            phases.installLocalMs += durationMs;
            log.event("info", "types.rebuild.local-dependency.profile", {
              app: app.name,
              alias: remote.alias,
              zipChanged: installed && previous ? previous.zipHash !== zip.zipHash : undefined,
              changed: installed?.changed,
              failed: !cancelled && installed === undefined,
              cancelled: cancelled || undefined,
              durationMs,
              ...timings,
            });
            context.typesDirectoryChanged?.(app.name, remote.alias);
          }
          dependencyHashes[name] = installed.zipHash;
          // ZIP timestamps can change without changing the installed compiler inputs.
          inputsByLink.set(dependency, [remote.alias, "", installed.filesFingerprint]);
          installedInputs.set(destination, {
            alias: remote.alias,
            fingerprint: installed.filesFingerprint,
            slowCheck:
              (parallel && (timings.installedReadMs ?? 0) >= slowInstalledCheckMs) || undefined,
          });
          if (installed.changed) recordInstall();
          if (
            installed.changed ||
            !sameRemote ||
            previous.zipHash !== installed.zipHash ||
            previous.filesFingerprint !== installed.filesFingerprint ||
            previous.fromManifest !== false
          ) {
            confirmations.saveInstall(link, installed.filesFingerprint, installed.zipHash, false);
            dirty = true;
          }
        };
        if (producer !== undefined) {
          await installLocal(producer, zips.get(producer)!);
          continue;
        }
        if (url === null) continue;
        let { filesFingerprint: fingerprint } =
          evidence ??
          (await measured(readEvidence, (durationMs) => (phases.installRemoteMs += durationMs)));
        // A missing provenance flag is ambiguous for older installs of same-named producers.
        const needsManifest =
          previous?.fromManifest === false ||
          (previous?.fromManifest === undefined && localNames.has(remote.name));
        if (
          !fingerprint ||
          fingerprint === EMPTY_TYPES_FINGERPRINT ||
          (previous !== null && (!sameRemote || previous.filesFingerprint !== fingerprint)) ||
          needsManifest
        ) {
          const fetchStarted = Date.now();
          const installed = await io
            .installRemoteTypes(
              app,
              remote,
              url.href,
              context.refetchCommand,
              undefined,
              log,
              context.apps,
              signal,
            )
            .finally(() => {
              phases.installRemoteMs += Date.now() - fetchStarted;
              context.typesDirectoryChanged?.(app.name, remote.alias);
            })
            .catch(async (error: unknown) => {
              if (signal?.aborted || fallback === undefined || !manifestUnavailable(error))
                throw error;
              if (!activeFallbacks.has(dependency)) {
                activeFallbacks.add(dependency);
                addConsumer(fallback);
                countRequiredLinks(fallback);
              }
              await build(fallback);
              const zip = zips.get(fallback);
              if (!zip) throw error;
              await installLocal(fallback, zip);
              log.event("warn", "types.rebuild.all.local-fallback", {
                app: app.name,
                alias: remote.alias,
                producer: fallback,
              });
              return undefined;
            });
          if (!installed) continue;
          confirmations.saveInstall(link, installed.filesFingerprint, installed.zipHash, true);
          fingerprint = installed.filesFingerprint;
          recordInstall();
          dirty = true;
        }
        inputsByLink.set(dependency, [remote.alias, url.href, fingerprint]);
        installedInputs.set(destination, { alias: remote.alias, fingerprint });
      }
      signal?.throwIfAborted();
      if (!generate) {
        outcome = installedAliases.length ? "installed" : "current";
        status(outcome);
        return;
      }
      const dependencyInputs = [...inputsByLink.values()];
      const fingerprint = (tsconfig: string) =>
        context.fingerprintInputs?.(app, customZipPath, tsconfig, dependencyInputs) ??
        inputsFingerprint(app, context, customZipPath, tsconfig, dependencyInputs);
      const readSources = () =>
        sourceIdentityAsync(app.folder, app.tsconfig, app.typesFolder, log, signal);
      const verifyInstalledInputs = async (phase: "before-publish" | "after-generation") => {
        for (const [destination, { alias, fingerprint }] of installedInputs) {
          const evidence = await readInstalledEvidenceAsync(
            destination,
            installedTypesLog(alias, phase),
            true,
            signal,
          );
          if (evidence.filesFingerprint !== fingerprint)
            throw new Error("Installed dependency types changed during type generation");
        }
      };
      const { sources, inputs } = await measured(
        async () => {
          if (retry) {
            for (const [zipPath, { zipHash, revision }] of localArchives) {
              signal?.throwIfAborted();
              const current = zipRevision(zipPath);
              if (current !== null && current === revision) continue;
              if (current !== null) {
                const archive = await readZipSnapshot(zipPath, signal);
                signal?.throwIfAborted();
                if (
                  archive.revision !== null &&
                  sha256(archive.bytes) === zipHash &&
                  zipRevision(zipPath) === archive.revision
                )
                  continue;
              }
              throw new DiagnosticError(
                "unzip: local ZIP changed while waiting for exclusive generation",
                {
                  stage: "archive",
                  reason: "fingerprint-mismatch",
                },
              );
            }
          }
          const sources = await readSources();
          const inputs = await fingerprint(sources.tsconfigFingerprint);
          await verifyConfig(app);
          return { sources, inputs };
        },
        (durationMs) => (phases.prepareMs += durationMs),
      );
      const verifyGeneration = (phase: "verifyBeforePublishMs" | "verifyAfterGenerationMs") =>
        measured(
          async () => {
            const after = await readSources();
            if (
              after.fingerprint !== sources.fingerprint ||
              (await fingerprint(after.tsconfigFingerprint)) !== inputs
            )
              throw new Error(CHANGED_CONFIG);
            await verifyInstalledInputs(
              phase === "verifyBeforePublishMs" ? "before-publish" : "after-generation",
            );
            await verifyConfig(app);
            signal?.throwIfAborted();
          },
          (durationMs) => {
            phases.verifyMs += durationMs;
            phases[phase] += durationMs;
          },
        );
      const previous = confirmations.generation(app.name);
      const cacheBypass: CacheBypass | undefined =
        context.useBuildCache === false
          ? "cache-disabled"
          : app.name === context.target
            ? "forced-rebuild"
            : previous && previous.sourceFingerprint !== sources.fingerprint
              ? "source-changed"
              : undefined;
      const buildArchiveIndex = localConsumers.has(app.name) || undefined;
      const archiveLog =
        log.enabled?.("debug") === false
          ? undefined
          : ({
              ...log,
              event: (level, event, fields) =>
                log.event(level, event, { app: app.name, ...resolveLogFields(fields) }),
            } satisfies LogContext);
      const generation: LocalGenerationInput = {
        appDir: app.folder,
        name: app.name,
        configFile: app.buildConfigFile ?? app.configFile,
        configInputs: app.configInputs,
        configDependencies: app.configDependencies,
        ...(app.bundler && { bundler: app.bundler }),
        ...(app.launchEnvironment ?? {
          envMode: context.envMode,
          ...(customZipPath === null &&
            app.bundler !== "rslib" && {
              env: readModeEnv(app.folder, context.envMode),
            }),
        }),
        workspaceFingerprint: inputs,
        confirmed:
          !cacheBypass && previous?.local
            ? { ...previous.local, zipHash: previous.zipHash }
            : undefined,
        cacheBypass,
        buildArchiveIndex,
        experimentalTspcApi,
        ...(readOverlap && { profileReadOverlap: true }),
        ...(isolated && { parallel: true }),
        ...(isolated && tsPatchCacheRoot && { tsPatchCacheRoot }),
        ...(exclusiveSlot && { exclusiveSlot }),
      };
      let result: LocalGenerationResult | undefined;
      const generateStarted = Date.now();
      const attemptStarted = performance.now();
      const mode = retry
        ? "exclusive-retry"
        : exclusiveSlot
          ? "exclusive"
          : parallel
            ? "parallel"
            : isolated
              ? "isolated-serial"
              : "serial";
      const attempt = { app: app.name, mode };
      log.event("debug", "types.rebuild.all.generation.started", {
        ...attempt,
        elapsedMs: Math.round(attemptStarted - buildsStarted),
      });
      try {
        if (customZipPath !== null) {
          const timings = (commandTimings = emptyGenerationPhaseTimings());
          const measure: MeasureGenerationPhase = (phase, work) =>
            measured(work, (duration) => (timings[phase] = (timings[phase] ?? 0) + duration));
          const before = zipRevision(customZipPath);
          await measure("compileMs", () =>
            io.runRebuildCommand(app, command, log, undefined, signal),
          );
          signal?.throwIfAborted();
          const zip = await measure("zipMs", () =>
            generatedZip(customZipPath, before, app.folder, buildArchiveIndex, archiveLog),
          );
          // A custom ZIP is evidence for published types, even though its command always runs.
          result = {
            ...zip,
            inputsFingerprint: inputs,
            current: false,
            cacheReason: "custom-command",
          };
        } else {
          generationAttempted = true;
          result = await io.generateLocalFederatedTypes(
            generation,
            undefined,
            recordGenerationTimings,
            signal,
            () => verifyGeneration("verifyBeforePublishMs"),
            archiveLog,
          );
        }
      } finally {
        phases.generateMs += Date.now() - generateStarted;
        const finished = performance.now();
        log.event("debug", "types.rebuild.all.generation.finished", {
          ...attempt,
          elapsedMs: Math.round(finished - buildsStarted),
          durationMs: Math.round(finished - attemptStarted),
          succeeded: result !== undefined,
          cached: result?.current,
        });
        context.typesDirectoryChanged?.(app.name);
      }
      const { current, timings } = result;
      const localFingerprint = result.inputsFingerprint;
      const zip: ProducerZip = {
        zipPath: result.zipPath,
        zipHash: result.zipHash,
        archiveIndex: result.archiveIndex,
        appDir: app.folder,
        checkOnDemand: current || undefined,
      };
      recordGenerationTimings(timings);
      cacheReason = result.cacheReason;
      cacheDetail = result.cacheDetail;
      const dependencyTypes = Object.fromEntries(
        dependencyInputs.map(([alias, , hash]) => [alias, hash]),
      );
      const priorTypes = previous?.local?.dependencyTypes;
      if (priorTypes && (cacheReason === "inputs-changed" || cacheReason === "source-changed")) {
        changedDependencies =
          [...new Set([...Object.keys(priorTypes), ...Object.keys(dependencyTypes)])]
            .filter(
              (alias) =>
                Object.hasOwn(priorTypes, alias) !== Object.hasOwn(dependencyTypes, alias) ||
                priorTypes[alias] !== dependencyTypes[alias],
            )
            .sort()
            .join(",") || undefined;
      }
      const builtAt = current ? previous?.builtAt : Date.now();
      signal?.throwIfAborted();
      await verifyGeneration("verifyAfterGenerationMs");
      signal?.throwIfAborted();
      zips.set(app.name, zip);
      if (
        !current ||
        !priorTypes ||
        previous?.tsconfigFingerprint !== sources.tsconfigFingerprint ||
        !confirmations.generationConfirmed(
          app.name,
          sources.fingerprint,
          zip.zipHash,
          dependencyHashes,
        )
      ) {
        confirmations.saveGeneration(
          app.name,
          sources.fingerprint,
          zip.zipHash,
          dependencyHashes,
          localFingerprint
            ? {
                zipPath: zip.zipPath,
                inputsFingerprint: localFingerprint,
                dependencyTypes,
              }
            : undefined,
          builtAt,
          { zipPath: zip.zipPath, tsconfigFingerprint: sources.tsconfigFingerprint },
        );
        dirty = true;
      }
      // Reuse is an event in this run. Keep the original ZIP timestamp in confirmations.
      const reusedAt = current ? Date.now() : undefined;
      log.event("debug", "types.rebuild.all.archive", () => ({
        app: app.name,
        status: current ? "cached" : "rebuilt",
        zipId: /^[a-f0-9]{64}$/.test(zip.zipHash) ? zip.zipHash.slice(0, 12) : undefined,
        builtAtMs: builtAt,
        reusedAtMs: reusedAt,
      }));
      const archive = {
        builtAt,
        ...(cacheReason && { cacheReason }),
        ...(cacheDetail && { cacheDetail }),
      };
      if (current) {
        report.current.push(app.name);
        outcome = "cached";
        status("cached", { ...archive, reusedAt });
        return;
      }
      report.rebuilt.push(app.name);
      if (result.dtsReadProfile) readOverlap?.addApp(result.dtsReadProfile);
      outcome = "rebuilt";
      status("rebuilt", archive);
    } catch (error) {
      if (signal?.aborted && error === signal.reason) {
        outcome = "cancelled";
        status("cancelled");
        throw error;
      }
      if (
        !signal?.aborted &&
        isolated &&
        generationAttempted &&
        error instanceof DiagnosticError &&
        error.details.reason === "parallel-output"
      ) {
        const durationMs = buildDuration();
        const { parallelCheck, exitCode, errorCode, npxReplyLines, npxEndLine } =
          diagnosticFields(error);
        log.event("debug", "types.rebuild.all.exclusive", {
          app: app.name,
          reason: "parallel-output",
          check: parallelCheck,
          exitCode,
          errorCode,
          npxReplyLines,
          npxEndLine,
        });
        // Keep the first attempt's timings if the build is cancelled while waiting to retry.
        status("queued");
        outcome = undefined;
        return {
          index,
          installedAliases,
          preparedDependencies,
          durationMs,
          phases,
          generationTimings,
        };
      }
      const issue = {
        app: app.name,
        reason: errorMessage(error),
        ...(error instanceof LocatedError && { problems: error.problems }),
      };
      report.failed.push(issue);
      outcome = "failed";
      status("failed", issue);
      log.event("error", "types.rebuild.all.failed", { app: app.name, ...safeError(error) });
      if (signal?.aborted) throw error;
    } finally {
      if (outcome) recordApp();
    }
  }
  let interruption: { error: unknown } | undefined;
  try {
    if (
      experimentalTsPatchCache &&
      !context.rebuildCommand.trim() &&
      order.filter(
        ({ app, generate }) =>
          generate && usesTsPatch({ compilerInstance: app.compilerInstance ?? undefined }),
      ).length > 1
    ) {
      try {
        const startedAt = performance.now();
        tsPatchCacheRoot = await mkdtemp(path.join(tmpdir(), "mf-tspc-cache-"));
        log.event("debug", "types.rebuild.tspc-cache.batch", {
          action: "opened",
          durationMs: Math.round(performance.now() - startedAt),
        });
      } catch {
        log.event("debug", "types.rebuild.tspc-cache.batch", {
          action: "fallback",
          reason: "cache-directory-unavailable",
        });
      }
    }
    if (concurrency === 1) {
      for (const { app } of order) await build(app.name);
    } else {
      const run = buildQueue(concurrency);
      const builds = new Map<string, Promise<void>>();
      const roots = order.filter(({ dependencies }) => dependencies.length === 0);
      const producers = new Set(order.flatMap(({ dependencies }) => dependencies));
      const sinks = order.filter(({ app }) => !producers.has(app.name));
      for (const node of order) {
        const dependencies = cycles.has(node.app.name) ? [] : node.dependencies;
        const ready = Promise.all(dependencies.map((name) => builds.get(name)));
        const result = ready.then(async () => {
          // A sole root or sink in this DAG cannot be ready alongside another job.
          const exclusiveSlot =
            cycles.size === 0 &&
            conflicts.size === 0 &&
            node.app.compilerInstance === "tspc" &&
            ((roots.length === 1 && roots[0] === node) ||
              (sinks.length === 1 && sinks[0] === node));
          const retry = await run(
            () => buildReady(node, true, undefined, exclusiveSlot || undefined),
            exclusiveSlot ? concurrency : 1,
          );
          if (retry) await run(() => buildReady(node, false, retry), concurrency);
        });
        builds.set(node.app.name, result);
      }
      const results = await Promise.allSettled(builds.values());
      for (const result of results) {
        if (result.status === "rejected" && (!signal?.aborted || result.reason !== signal.reason))
          throw result.reason;
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
    if (error !== signal.reason) interruption = { error };
  } finally {
    if (tsPatchCacheRoot) {
      const startedAt = performance.now();
      await rm(tsPatchCacheRoot, { recursive: true, force: true }).then(
        () =>
          log.event("debug", "types.rebuild.tspc-cache.batch", {
            action: "cleaned",
            durationMs: Math.round(performance.now() - startedAt),
          }),
        () =>
          log.event("debug", "types.rebuild.tspc-cache.batch", {
            action: "cleanup-failed",
          }),
      );
    }
  }
  context.onFinishing?.();
  if (dirty) {
    try {
      await context.persist();
    } catch (error) {
      if (!interruption) throw error;
      log.event("error", "confirmations.save.failed", safeError(error));
    }
  }
  if (interruption) throw interruption.error;
  const overlap = readOverlap?.result();
  if (overlap) {
    log.event("debug", "types.rebuild.dts.read-overlap", overlap.summary);
    for (const category of overlap.categories)
      log.event("debug", "types.rebuild.dts.read-overlap.category", category);
  }
  return report;
}

function buildConcurrency(
  context: RebuildAllContext,
  order: ReturnType<typeof workspaceTypesPlan>["order"],
) {
  const limit = context.buildConcurrency ?? 1;
  if (!Number.isSafeInteger(limit) || limit <= 1)
    return { concurrency: 1, serialReason: "concurrency-setting" };
  if (order.length < 2) return { concurrency: 1, serialReason: "fewer-than-two-apps" };
  // Shell commands can write outside their app, and a manifest fallback can introduce another dependency.
  if (context.rebuildCommand.trim() || context.refetchCommand.trim())
    return { concurrency: 1, serialReason: "custom-command" };
  if (order.some(({ links }) => links.some(({ fallback }) => fallback !== undefined)))
    return { concurrency: 1, serialReason: "manifest-fallback" };
  try {
    const roots = order
      .map(({ app }) => {
        const folder = realpathSync.native(app.folder);
        const key = process.platform === "linux" ? folder : folder.toLowerCase();
        return key.endsWith(path.sep) ? key : key + path.sep;
      })
      .sort();
    if (roots.some((root, index) => index > 0 && root.startsWith(roots[index - 1])))
      return { concurrency: 1, serialReason: "overlapping-apps" };
  } catch {
    return { concurrency: 1, serialReason: "unresolved-app-path" };
  }
  return { concurrency: Math.min(limit, order.length) };
}

function buildQueue(limit: number) {
  let used = 0;
  const waiting: { slots: number; start(): void }[] = [];
  const drain = () => {
    while (waiting[0] && used + waiting[0].slots <= limit) {
      const { slots, start } = waiting.shift()!;
      used += slots;
      start();
    }
  };
  return <T>(work: () => Promise<T>, slots = 1): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      waiting.push({
        slots,
        start: () => {
          void work()
            .then(resolve, reject)
            .finally(() => {
              used -= slots;
              drain();
            });
        },
      });
      drain();
    });
}

async function measured<T>(work: () => Promise<T>, add: (durationMs: number) => void): Promise<T> {
  const started = Date.now();
  try {
    return await work();
  } finally {
    add(Date.now() - started);
  }
}
