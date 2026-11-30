import { sourceIdentityAsync } from "../../../entities/federated-types/index.ts";
import { hashManifestZip, type LocalApp } from "../../../entities/microfrontend/index.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { safeError } from "../../../shared/lib/logging.ts";
import { runShell } from "../../../shared/lib/shell.ts";
import { localManifestUrl } from "../../../shared/lib/urls.ts";
import { resolveManifestPath } from "../../init-settings/index.ts";
import { installRemoteTypes } from "../../refetch-types/index.ts";
import type { RebuildContext } from "../models/workflow.ts";
import { runRebuildCommand } from "./command.ts";
import { collectProducerEvidence, dependencyEvidence } from "./evidence.ts";
import { generateFederatedTypes } from "./generate.mts";
import { inputsFingerprint } from "./inputs-fingerprint.ts";
import { chainDependencies, rebuildPlan } from "./plan.ts";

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
  const reachable = new Set<string>();
  const visit = (name: string) => {
    if (reachable.has(name)) return;
    reachable.add(name);
    const app = local.get(name);
    if (!app) throw new Error(`missing local node: ${name}`);
    for (const dependency of chainDependencies(app.remotes, local)) visit(dependency);
  };
  visit(root);
  const nodes: ReturnType<typeof collectProducerEvidence>[] = [];
  for (const name of reachable) {
    const app = local.get(name)!;
    nodes.push(
      operations.collectProducerEvidence(
        app,
        apps,
        book,
        confirmations,
        log,
        await readSources(app),
      ),
    );
  }
  const plan = rebuildPlan(root, nodes);
  const lastBuild = plan.filter(({ action }) => action === "rebuild").at(-1);
  log.event("debug", "types.rebuild.plan", () => ({
    order: plan.map((step) => step.name).join(" -> "),
  }));
  for (const step of plan) {
    signal?.throwIfAborted();
    const evidence = nodes.find((node) => node.name === step.name);
    log.event("debug", "types.rebuild.step", {
      app: step.name,
      action: step.action,
      sourceFreshness: evidence?.sourceFreshness,
      zipReachable: evidence?.zipReachable,
      reason:
        step.action === "skip"
          ? "sources-and-dependencies-fresh"
          : "sources-zip-or-dependencies-not-fresh",
    });
    if (step.action === "skip") continue;
    const app = apps.find((item) => item.name === step.name);
    if (!app) throw new Error(`missing local node: ${step.name}`);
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
        }
      } catch (error) {
        if (signal?.aborted && installedAny) {
          await persist().catch((saveError: unknown) => {
            if (error === signal.reason) throw saveError;
          });
        }
        throw error;
      }
      await persist();
    }
    signal?.throwIfAborted();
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
    let zipHash: string;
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
        zipHash = (
          await operations.generateFederatedTypes(
            {
              appDir: app.folder,
              name: app.name,
              configFile: app.buildConfigFile ?? app.configFile,
              configInputs: app.configInputs,
              configDependencies: app.configDependencies,
              ...(app.bundler && { bundler: app.bundler }),
              ...(app.launchEnvironment ?? { envMode: context.settings.envMode }),
              port: app.port,
              manifestPath,
            },
            signal,
            verifySources,
          )
        ).zipHash;
      }
    } finally {
      context.typesDirectoryChanged?.(app.name);
    }
    signal?.throwIfAborted();
    await verifySources();
    signal?.throwIfAborted();
    log.event("debug", "types.generate.completed", { app: app.name });
    published.set(app.name, zipHash);
    const { dependencyZipHashes } = dependencyEvidence(app, apps, book, published);
    const previous = confirmations.generation(app.name);
    const unchanged = confirmations.generationConfirmed(
      app.name,
      sources.fingerprint,
      zipHash,
      dependencyZipHashes,
    );
    confirmations.saveGeneration(
      app.name,
      sources.fingerprint,
      zipHash,
      dependencyZipHashes,
      unchanged ? previous?.local : undefined,
      (unchanged ? previous?.builtAt : undefined) ?? Date.now(),
    );
    if (step === lastBuild) context.onFinishing?.();
    await persist();
    context.rebuilt(app.name);
  }
}
