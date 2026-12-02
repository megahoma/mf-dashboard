import {
  publishedArchiveMatchesLocal,
  sourceFreshness,
  sourceIdentity,
  sourceIdentityAsync,
  type ConfirmationStore,
  type GenerationConfirmation,
  type SourceIdentity,
} from "../../../entities/federated-types/index.ts";
import {
  appProbeId,
  indexedApps,
  type ArtifactProbe,
  type LocalApp,
  type ProbeBook,
  type ProbeResult,
} from "../../../entities/microfrontend/index.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { safeError } from "../../../shared/lib/logging.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import type { ProducerSnapshot } from "../models/evidence.ts";
import type { PublishedZip } from "../models/workflow.ts";
import { chainDependencies } from "./plan.ts";

// A verified publication supersedes the earlier probe only until another probe arrives.
export function pendingPublishedHash(probe: ProbeResult | undefined, published?: PublishedZip) {
  if (published && published.previousProbe === probe) return published.zipHash;
}

export function dependencyEvidence(
  app: LocalApp,
  apps: readonly LocalApp[],
  book: ProbeBook,
  published: ReadonlyMap<string, PublishedZip> = new Map(),
) {
  const dependencies = chainDependencies(app.remotes, indexedApps(apps));
  const dependencyZipHashes: Record<string, string> = Object.create(null);
  for (const name of dependencies) {
    const probe = book.apps.get(appProbeId(name));
    const hash = pendingPublishedHash(probe, published.get(name)) ?? probe?.zipHash;
    if (hash) dependencyZipHashes[name] = hash;
  }
  return { dependencies, dependencyZipHashes };
}

export function collectProducerEvidence(
  app: LocalApp,
  apps: readonly LocalApp[],
  book: ProbeBook,
  confirmations: ConfirmationStore,
  log: LogContext = noLog,
  sources = sourceIdentity(app.folder, app.tsconfig, app.typesFolder, log),
  published?: ReadonlyMap<string, PublishedZip>,
): ProducerSnapshot {
  return producerSnapshot(app, apps, book, confirmations, sources, published);
}

export async function collectProducerEvidenceAsync(
  app: LocalApp,
  apps: readonly LocalApp[],
  book: ProbeBook,
  confirmations: ConfirmationStore,
  compareZip: ReturnType<typeof createPublishedZipComparison>,
  log: LogContext = noLog,
  allowDownload = true,
  sources?: SourceIdentity,
): Promise<ProducerSnapshot> {
  sources ??= await sourceIdentityAsync(app.folder, app.tsconfig, app.typesFolder, log);
  const snapshot = producerSnapshot(app, apps, book, confirmations, sources);
  if (snapshot.sourceFreshness !== "unknown" || !snapshot.zipReachable) return snapshot;
  const saved = confirmations.generation(app.name);
  if (!saved || saved.sourceFingerprint !== sources.fingerprint) return snapshot;
  const built = Object.entries(saved.builtDependencyHashes);
  if (built.length !== Object.keys(snapshot.dependencyZipHashes).length) return snapshot;
  for (const [name, hash] of built) {
    const observed = snapshot.dependencyZipHashes[name];
    if (observed === hash) continue;
    const dependency = confirmations.generation(name);
    if (!observed || dependency?.zipHash !== hash) return snapshot;
    if (!(await compareZip(dependency, book.apps.get(appProbeId(name)), log, allowDownload)))
      return snapshot;
  }
  if (!(await compareZip(saved, book.apps.get(appProbeId(app.name)), log, allowDownload)))
    return snapshot;
  return { ...snapshot, generationConfirmed: true, sourceFreshness: "fresh" };
}

export function createPublishedZipComparison(signal?: AbortSignal) {
  const checked = new Map<string, { key: string; result: Promise<boolean> }>();
  return (
    saved: GenerationConfirmation,
    probe: ArtifactProbe | undefined,
    log: LogContext,
    allowDownload = true,
  ): Promise<boolean> => {
    signal?.throwIfAborted();
    if (!probe?.zipHash) return Promise.resolve(false);
    if (saved.zipHash === probe.zipHash) return Promise.resolve(true);
    const zipPath = saved.zipPath ?? saved.local?.zipPath;
    if (!zipPath || !probe.zipUrl) return Promise.resolve(false);
    const key = JSON.stringify([zipPath, saved.zipHash, probe.zipUrl, probe.zipHash]);
    const previous = checked.get(saved.name);
    if (previous?.key === key) return previous.result;
    if (!allowDownload) return Promise.resolve(false);
    const result = publishedArchiveMatchesLocal(
      { zipPath, zipHash: saved.zipHash },
      { url: probe.zipUrl, expectedZipHash: probe.zipHash },
      log,
      signal,
    ).catch((error: unknown) => {
      if (checked.get(saved.name)?.result === result) checked.delete(saved.name);
      signal?.throwIfAborted();
      log.event("debug", "types.source.zip-comparison-failed", {
        app: saved.name,
        ...safeError(error),
      });
      return false;
    });
    checked.set(saved.name, { key, result });
    return result;
  };
}

function producerSnapshot(
  app: LocalApp,
  apps: readonly LocalApp[],
  book: ProbeBook,
  confirmations: ConfirmationStore,
  sources: SourceIdentity,
  published?: ReadonlyMap<string, PublishedZip>,
): ProducerSnapshot {
  const probe = book.apps.get(appProbeId(app.name));
  const zipHash = pendingPublishedHash(probe, published?.get(app.name)) ?? probe?.zipHash ?? null;
  const zipMtime = zipHash === probe?.zipHash ? probe.zipMtime : null;
  const sourceFingerprint = sources.fingerprint;
  const { dependencies, dependencyZipHashes } = dependencyEvidence(app, apps, book, published);
  const generationConfirmed =
    zipHash !== null &&
    confirmations.generationConfirmed(app.name, sourceFingerprint, zipHash, dependencyZipHashes);
  return {
    name: app.name,
    dependencies,
    dependencyZipHashes,
    sourceFingerprint,
    generationConfirmed,
    zipMtime,
    sourceSavedAt: sources.savedAt,
    zipReachable: probe?.zipUrl != null && probe.zipHash != null,
    sourceFreshness: sourceFreshness({
      zipMtime,
      sourceSavedAt: sources.savedAt,
      generationConfirmed,
    }),
    zipHash,
    builtDependencyHashes: confirmations.generation(app.name)?.builtDependencyHashes,
  };
}
