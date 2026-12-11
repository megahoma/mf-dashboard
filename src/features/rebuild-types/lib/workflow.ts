import {
  sourceIdentityAsync,
  type InstallTypesResult,
} from "../../../entities/federated-types/index.ts";
import {
  appProbeId,
  hashManifestZip,
  type LocalApp,
} from "../../../entities/microfrontend/index.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { resolveLogFields, safeError } from "../../../shared/lib/logging.ts";
import { runShell } from "../../../shared/lib/shell.ts";
import { localManifestUrl } from "../../../shared/lib/urls.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { resolveManifestPath } from "../../init-settings/index.ts";
import { installRemoteTypes } from "../../refetch-types/index.ts";
import type { RebuildContext } from "../models/workflow.ts";
import { runRebuildCommand } from "./command.ts";
import {
  collectProducerEvidence,
  createPublishedZipComparison,
  dependencyEvidence,
} from "./evidence.ts";
import { generateFederatedTypes } from "./generate.mts";
import { inputsFingerprint } from "./inputs-fingerprint.ts";
import { chainDependencies, matchesDependencyZip, rebuildPlan } from "./plan.ts";

export async function rebuildTypes(
  root: string,
  context: RebuildContext,
  operations = {
    collectProducerEvidence,
    installRemoteTypes,
    generateFederatedTypes,
    hashManifestZip,
    runShell,
  },
): Promise<void> {
  const { apps, book, confirmations, published, signal } = context;
  signal?.throwIfAborted();
  const log = context.log ?? noLog;
  const readSources = async (app: LocalApp, fresh = false) => {
    const sources = await sourceIdentityAsync(
      app.folder,
      app.tsconfig,
      app.typesFolder,
      log,
      signal,
      fresh,
    );
    signal?.throwIfAborted();
    return sources;
  };
  const persist = async () => {
    try {
      await context.persist();
    } catch (error) {
      log.event("error", "confirmations.save.failed", safeError(error));
      throw error;
    }
  };
  const local = new Map(apps.filter((app) => app.generateTypes).map((app) => [app.name, app]));
  const visited = new Set<string>();
  const order: string[] = [];
  const visit = (name: string) => {
    if (visited.has(name)) return;
    visited.add(name);
    const app = local.get(name);
    if (!app) throw new Error(`missing local node: ${name}`);
    for (const dependency of chainDependencies(app.remotes, local)) visit(dependency);
    order.push(name);
  };
  visit(root);
  const compareZip = createPublishedZipComparison(signal);
  const nodes = new Map<string, ReturnType<typeof collectProducerEvidence>>();
  let recheckCount = 0;
  for (const name of order) {
    const app = local.get(name)!;
    const sources = await readSources(app);
    const evidence = operations.collectProducerEvidence(
      app,
      apps,
      book,
      confirmations,
      log,
      sources,
      published,
    );
    const saved = confirmations.generation(name);
    const probe = book.apps.get(appProbeId(name));
    const matchesConfig = saved?.tsconfigFingerprint === sources.tsconfigFingerprint;
    let matchesZip = saved?.zipHash === evidence.zipHash;
    if (
      matchesConfig &&
      saved.sourceFingerprint === sources.fingerprint &&
      (evidence.sourceFreshness === "fresh" ||
        (evidence.sourceFreshness === "unknown" &&
          Object.keys(saved.builtDependencyHashes).length === evidence.dependencies.length &&
          evidence.dependencies.every((dependencyName) => {
            const dependency = nodes.get(dependencyName);
            return (
              dependency?.zipHash != null &&
              dependency.zipHash === evidence.dependencyZipHashes[dependencyName] &&
              Object.hasOwn(saved.builtDependencyHashes, dependencyName) &&
              matchesDependencyZip(dependency, saved.builtDependencyHashes[dependencyName])
            );
          })))
    ) {
      if (
        !matchesZip &&
        (saved.zipPath || saved.local) &&
        probe?.zipUrl &&
        probe.zipHash === evidence.zipHash
      ) {
        recheckCount = nodes.size + 1;
        matchesZip = await compareZip(saved, probe, log);
        if (matchesZip) evidence.equivalentZipHash = saved.zipHash;
      }
      if (matchesZip) evidence.sourceFreshness = "fresh";
    }
    nodes.set(name, { ...evidence, tsconfigConfirmed: matchesConfig && matchesZip });
  }
  // A download can outlast the source and config checks already made for other apps.
  const orderedNodes = [...nodes.values()];
  for (const node of orderedNodes.slice(0, recheckCount)) {
    if (!node.tsconfigConfirmed || !node.zipReachable || node.sourceFreshness !== "fresh") continue;
    const current = await readSources(local.get(node.name)!, true);
    node.tsconfigConfirmed =
      current.tsconfigFingerprint === confirmations.generation(node.name)?.tsconfigFingerprint;
    if (current.fingerprint !== node.sourceFingerprint) node.sourceFreshness = "stale";
  }
  const plan = rebuildPlan(root, orderedNodes);
  const lastBuild = plan.filter(({ action }) => action === "rebuild").at(-1);
  log.event("debug", "types.rebuild.plan", () => ({
    order: plan.map((step) => step.name).join(" -> "),
  }));
  for (const step of plan) {
    signal?.throwIfAborted();
    const evidence = nodes.get(step.name);
    log.event("debug", "types.rebuild.step", {
      app: step.name,
      action: step.action,
      sourceFreshness: evidence?.sourceFreshness,
      tsconfigConfirmed: evidence?.tsconfigConfirmed,
      zipReachable: evidence?.zipReachable,
      reason:
        step.action === "skip"
          ? "sources-and-dependencies-fresh"
          : "sources-zip-or-dependencies-not-fresh",
    });
    if (step.action === "skip") continue;
    const app = apps.find((item) => item.name === step.name);
    if (!app) throw new Error(`missing local node: ${step.name}`);
    const installedDependencies = new Map<string, InstallTypesResult>();
    let changedDependency: string | undefined;
    if (app.consumeTypes) {
      let installedAny = false;
      try {
        for (const remote of app.remotes) {
          signal?.throwIfAborted();
          const producer = apps.find((item) => item.name === remote.name);
          const manifestUrl =
            producer?.generateTypes && producer.port != null
              ? localManifestUrl(producer.port, producer.manifestPath)
              : remote.url;
          if (manifestUrl == null) throw new Error(`unreachable dependency: ${remote.name}`);
          const installed = await operations
            .installRemoteTypes(
              app,
              remote,
              manifestUrl,
              context.refetchCommand(),
              undefined,
              log,
              apps,
              signal,
            )
            .finally(() => context.typesDirectoryChanged?.(app.name, remote.alias));
          const url = remote.url ?? manifestUrl;
          confirmations.saveInstall(
            {
              consumer: app.name,
              alias: remote.alias,
              remoteName: remote.name,
              url,
            },
            installed.filesFingerprint,
            installed.zipHash,
            manifestUrl === url,
          );
          installedAny = true;
          if (producer?.generateTypes) {
            const previous = installedDependencies.get(producer.name);
            if (previous && previous.filesFingerprint !== installed.filesFingerprint) {
              changedDependency = producer.name;
              break;
            }
            installedDependencies.set(producer.name, installed);
          }
        }
      } catch (error) {
        if (signal?.aborted && installedAny) {
          await persist().catch((saveError: unknown) => {
            if (error === signal.reason) throw saveError;
          });
        }
        throw error;
      }
      if (changedDependency !== undefined) confirmations.deleteGeneration(app.name);
      await persist();
    }
    signal?.throwIfAborted();
    if (changedDependency !== undefined)
      throw new Error(`Dependency types changed between installs: ${changedDependency}`);
    const manifestPath = resolveManifestPath(
      context.settings["mf-dashboard.apps"]?.[app.settingsKey ?? app.name]?.manifestPath,
      app.manifestPath,
    );
    const sources = await readSources(app, true);
    const inputs = inputsFingerprint(app, context.settings, null, sources.tsconfigFingerprint, []);
    const verifySources = async () => {
      const after = await readSources(app, true);
      if (
        sources.fingerprint !== after.fingerprint ||
        inputs !== inputsFingerprint(app, context.settings, null, after.tsconfigFingerprint, [])
      ) {
        throw new Error(
          `Sources or build configuration changed during type generation: ${app.name}`,
        );
      }
    };
    const previousProbe = book.apps.get(appProbeId(app.name));
    let zipHash: string;
    let zipPath: string | undefined;
    try {
      if (context.settings.rebuildCommand.trim() !== "") {
        await runRebuildCommand(
          app,
          context.settings.rebuildCommand,
          log,
          operations.runShell,
          signal,
        );
        if (app.port == null) throw new Error("generated zip is not published by a manifest");
        zipHash = (
          await operations.hashManifestZip({
            appDir: app.folder,
            hostName: app.name,
            remoteName: app.name,
            alias: app.name,
            manifestUrl: localManifestUrl(app.port, manifestPath),
            ...(signal && { signal }),
          })
        ).zipHash;
      } else {
        const archiveLog: LogContext | undefined =
          log.enabled?.("debug") === false
            ? undefined
            : {
                ...log,
                event: (level, event, fields) =>
                  log.event(level, event, { app: app.name, ...resolveLogFields(fields) }),
              };
        ({ zipHash, zipPath } = await operations.generateFederatedTypes(
          {
            appDir: app.folder,
            name: app.name,
            configFile: app.buildConfigFile ?? app.configFile,
            configInputs: app.configInputs,
            configDependencies: app.configDependencies,
            ...(app.bundler && { bundler: app.bundler }),
            ...(app.launchEnvironment ?? { envMode: context.settings.envMode }),
            experimentalTspcApi: context.experimentalTspcApi,
            port: app.port,
            manifestPath,
          },
          signal,
          verifySources,
          archiveLog,
        ));
      }
    } finally {
      context.typesDirectoryChanged?.(app.name);
    }
    signal?.throwIfAborted();
    await verifySources();
    signal?.throwIfAborted();
    log.event("debug", "types.generate.completed", { app: app.name });
    published.set(app.name, { zipHash, previousProbe });
    const { dependencyZipHashes } = dependencyEvidence(app, apps, book, published);
    for (const [name, { zipHash }] of installedDependencies) dependencyZipHashes[name] = zipHash;
    const previous = confirmations.generation(app.name);
    const unchanged = confirmations.generationConfirmed(
      app.name,
      sources.fingerprint,
      zipHash,
      dependencyZipHashes,
    );
    const verifiedZipPath = zipPath ?? (unchanged ? previous?.zipPath : undefined);
    confirmations.saveGeneration(
      app.name,
      sources.fingerprint,
      zipHash,
      dependencyZipHashes,
      unchanged ? previous?.local : undefined,
      (unchanged ? previous?.builtAt : undefined) ?? Date.now(),
      {
        tsconfigFingerprint: sources.tsconfigFingerprint,
        ...(verifiedZipPath !== undefined && { zipPath: verifiedZipPath }),
      },
    );
    if (step === lastBuild) context.onFinishing?.();
    await persist();
    context.rebuilt(app.name);
  }
}
