import { isDeepStrictEqual } from "node:util";
import {
  appProbeId,
  createProbeBook,
  externalManifestId,
  linkProbeId,
  remoteLinkKey,
  type ArtifactProbe,
  type LinkProbeResult,
  type LocalApp,
  type ProbeBook,
  type ProbeResult,
  type RemoteLink,
} from "../../../entities/microfrontend/index.ts";
import type { ProblemDraft, StatusInput } from "../../../entities/status/index.ts";
import { WORKSPACE_DEFAULTS } from "../../../features/init-settings/index.ts";
import { terms, type DashboardTerms } from "../../../shared/config/index.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { logDuration, resolveLogFields, safeError } from "../../../shared/lib/logging.ts";
import { localManifestUrl } from "../../../shared/lib/urls.ts";
import type { LogContext, LogFields } from "../../../shared/models/logging.ts";
import { createAppParseCache, withDiscoveryCache } from "../lib/app-parse-cache.ts";
import {
  discoveredNames,
  discoveryFilesAreCurrent,
  discoveryKey,
  planDiscovery,
  prepareDiscoverySnapshot,
} from "../lib/discovery.ts";
import { beginRefetch, endRefetch, linksOf } from "../lib/links.ts";
import { dashboardNodes, dashboardProblemDrafts } from "../lib/presentation.ts";
import { resolveRowAction } from "../lib/targets.ts";
import type { WorkspaceGraph } from "../lib/workspace-graph.ts";
import type { DashboardNode, DashboardSort, DashboardStructure } from "./presentation.ts";
import type {
  AppParseCache,
  DashboardPorts,
  DiscoverySnapshot,
  KnownAppsTask,
} from "./session-types.ts";
import type { TypesDirectoryLookup } from "./targets.ts";

function appManifestUrl(app: LocalApp): string | null {
  return app.manifest && app.port !== null ? localManifestUrl(app.port, app.manifestPath) : null;
}

function sameProbeRows(
  previous: ReadonlyMap<string, ArtifactProbe & { portOpen?: boolean }>,
  next: ReadonlyMap<string, ArtifactProbe & { portOpen?: boolean }>,
): boolean {
  if (previous.size !== next.size) return false;
  for (const [id, result] of next) {
    const old = previous.get(id);
    if (
      !old ||
      old.portOpen !== result.portOpen ||
      old.manifestReachable !== result.manifestReachable ||
      old.manifestValid !== result.manifestValid ||
      old.requestFailure !== result.requestFailure ||
      old.buildVersion !== result.buildVersion ||
      !isDeepStrictEqual(old.exposes, result.exposes) ||
      !isDeepStrictEqual(old.shared, result.shared)
    )
      return false;
  }
  return true;
}

export class DashboardSession {
  loaded: LocalApp[] = [];
  typesApps: readonly LocalApp[] = [];
  hasConfiguredApps = false;
  workspaceGraph?: WorkspaceGraph;
  private appliedGraph?: WorkspaceGraph;
  manualProbeOnly = false;
  ownershipSources: ReadonlySet<string> = new Set();
  extraUrls: string[] = [];
  structure: DashboardStructure = "tree";
  flatSort: DashboardSort = "name";
  terms: DashboardTerms = terms;
  typesForLink: (link: RemoteLink) => StatusInput["typesState"] = () => "unknown";
  typesAutoCheck: boolean = WORKSPACE_DEFAULTS["mf-dashboard.types.autoCheck"];
  beforeRefreshChange: (log?: LogContext, probed?: boolean) => boolean = () => false;
  onRefreshFailed: () => void = () => {};
  probeRunning = false;
  readonly pending = new Set<string>();
  readonly refetchErrors = new Set<string>();
  readonly scriptGaps = new Set<string>();
  readonly rebuildErrors = new Map<string, string>();
  private readonly ports: DashboardPorts;
  private readonly appCache: AppParseCache;
  private readonly log: LogContext;
  private activeLog: LogContext = noLog;
  private pathWarnings = new Set<string>();
  private preparedDiscovery: DiscoverySnapshot | undefined;
  readonly book: ProbeBook;
  renderTypesDirectory?: TypesDirectoryLookup;
  private readonly onChange: () => void;

  constructor(
    ports: DashboardPorts,
    book: ProbeBook,
    onChange: () => void = () => {},
    log: LogContext = noLog,
  ) {
    this.log = log;
    this.appCache = createAppParseCache({
      event: (...args) => this.activeLog.event(...args),
      operation: (source) => this.activeLog.operation(source),
    });
    this.ports = ports;
    this.book = book;
    this.onChange = onChange;
  }

  async refresh(
    source = "manual",
    log = this.log.operation(source),
    {
      discovery,
      onAppsReady,
      selectTypeLinks,
    }: {
      discovery?: KnownAppsTask["discovery"];
      onAppsReady?: () => void;
      selectTypeLinks?: (apps: readonly LocalApp[]) => ReadonlySet<string>;
    } = {},
  ): Promise<void> {
    this.activeLog = log;
    const seenWarnings = new Set<string>();
    const loadLog: LogContext = {
      enabled: (level) => log.enabled?.(level) ?? true,
      operation: (source) => log.operation(source),
      event: (level, event, fields) => {
        if (level === "warn" && event === "config.path.invalid") {
          const values = resolveLogFields(fields);
          const key = String(values?.app);
          seenWarnings.add(key);
          if (this.pathWarnings.has(key)) return;
          log.event(level, event, values);
        } else log.event(level, event, fields);
      },
    };
    const started = Date.now();
    log.event(source === "timer" ? "debug" : "info", "refresh.started");
    let snapshot = this.captureRefreshState();
    let hasConfiguredApps = this.hasConfiguredApps;
    let failureFields: LogFields = {};
    let publishedStructure = false;
    let changed = false;
    let structureAtProbe = this.structure;
    try {
      const current = this.ports.readSettings();
      const previousManualProbeOnly = this.manualProbeOnly;
      this.manualProbeOnly = current.probeIntervalMs === 0;
      const probe = !this.manualProbeOnly || source === "manual" || source === "types";
      this.probeRunning = probe;
      const roots = this.ports.roots();
      let configured = Object.keys(current.apps ?? {}).length;
      hasConfiguredApps = roots.length > 0 && configured > 0;
      const extraUrls = [...current.extraManifestUrls];
      // A flat/tree toggle during the probe updates this.structure in place.
      this.structure = current.structure === "flat" ? "flat" : "tree";
      structureAtProbe = this.structure;
      let ownershipSources = new Set<string>();
      let loaded: LocalApp[] = [];
      const graph = this.ports.graph;
      if (graph) {
        const previous = this.workspaceGraph;
        const read = source === "timer" && previous ? previous : await graph.read(roots, loadLog);
        const workspace =
          selectTypeLinks &&
          previous &&
          previous === this.appliedGraph &&
          isDeepStrictEqual(previous, read)
            ? previous
            : read;
        if (
          source === "graph" &&
          previous &&
          previous === this.appliedGraph &&
          workspace.apps.length > 0 === this.hasConfiguredApps &&
          previousManualProbeOnly === this.manualProbeOnly &&
          snapshot.structure === this.structure &&
          isDeepStrictEqual(snapshot.extraUrls, extraUrls) &&
          isDeepStrictEqual(previous, workspace)
        ) {
          this.probeRunning = false;
          log.event("debug", "graph.refresh.unchanged");
          return;
        }
        this.workspaceGraph = workspace;
        changed =
          !previous ||
          previous.incomplete !== workspace.incomplete ||
          previous.files.length !== workspace.files.length;
        loaded = workspace.apps;
        ownershipSources = new Set(workspace.ownershipSources);
        configured = loaded.length;
        hasConfiguredApps = configured > 0;
        if (
          probe &&
          !selectTypeLinks &&
          previous !== workspace &&
          (!previous ||
            !isDeepStrictEqual(this.loaded, loaded) ||
            !isDeepStrictEqual(this.extraUrls, extraUrls))
        ) {
          // Publish the saved structure before any network or type freshness checks.
          this.applyRefreshState({
            apps: new Map(),
            links: new Map(),
            extras: new Map(),
            loaded,
            extraUrls,
            structure: this.structure,
          });
          this.typesApps = loaded;
          this.hasConfiguredApps = hasConfiguredApps;
          snapshot = this.captureRefreshState();
          publishedStructure = true;
          this.onChange();
        }
      } else if (roots.length && current.apps) {
        if (this.ports.loadKnownAsync && configured > 0) {
          ({ apps: loaded, ownershipSources } = await this.ports.loadKnownAsync(
            roots,
            current,
            loadLog,
            discovery,
          ));
        } else {
          loaded = this.ports.loadKnown(
            roots,
            current.apps,
            current.envMode,
            current.ignorePaths,
            withDiscoveryCache(this.appCache, discovery),
            loadLog,
            current.startScript,
            ownershipSources,
          );
        }
      }
      logDuration(log, "config.loaded", started, {
        configured,
        loaded: loaded.length,
      });
      const names = new Set<string>();
      for (const app of loaded) {
        if (names.has(app.name)) {
          this.typesApps = loaded;
          failureFields = { reason: "duplicate-federation-name", app: app.name };
          throw new Error(`duplicate federation name: ${app.name}`);
        }
        names.add(app.name);
      }
      if (hasConfiguredApps) onAppsReady?.();
      // The probe writes `staged`. The visible book stays put until the swap below.
      const staged = createProbeBook();
      staged.zips = new Map(this.book.zips);
      staged.manifestFacts = new Map(this.book.manifestFacts);
      const sameApps = isDeepStrictEqual(snapshot.loaded, loaded);
      if (sameApps) loaded = snapshot.loaded;
      const sameExtras = isDeepStrictEqual(snapshot.extraUrls, extraUrls);
      const links = linksOf(loaded);
      const typeLinks = selectTypeLinks?.(loaded);
      if (!probe || typeLinks) {
        // Keep results for unchanged targets outside this probe.
        const oldApps = new Map(snapshot.loaded.map((app) => [app.name, app]));
        for (const app of loaded) {
          const id = appProbeId(app.name);
          const previous = snapshot.apps.get(id);
          const oldApp = oldApps.get(app.name);
          if (
            previous &&
            oldApp?.port === app.port &&
            appManifestUrl(oldApp) === appManifestUrl(app)
          )
            staged.apps.set(id, previous);
        }
        for (const link of links) {
          const id = linkProbeId(link);
          const previous = snapshot.links.get(id);
          if (previous) staged.links.set(id, previous);
        }
        for (const url of extraUrls) {
          const id = externalManifestId(url);
          const previous = snapshot.extras.get(id);
          if (previous) staged.extras.set(id, previous);
        }
      }
      if (probe)
        await this.ports.probe(staged, {
          apps: loaded,
          links,
          extraManifestUrls: extraUrls,
          log,
          typeLinks,
        });
      if (typeLinks && (!sameApps || !sameExtras)) {
        const manifests = new Set([
          ...loaded.map(appManifestUrl),
          ...links.map(({ url }) => url),
          ...extraUrls,
        ]);
        for (const url of staged.manifestFacts.keys())
          if (!manifests.has(url)) staged.manifestFacts.delete(url);
        const archives = new Set<string>();
        for (const probes of [staged.apps, staged.links, staged.extras])
          for (const probe of probes.values()) if (probe.zipUrl) archives.add(probe.zipUrl);
        for (const { artifact } of staged.manifestFacts.values())
          if (artifact.zipUrl) archives.add(artifact.zipUrl);
        for (const url of staged.zips.keys()) if (!archives.has(url)) staged.zips.delete(url);
      }
      changed ||=
        publishedStructure ||
        this.hasConfiguredApps !== hasConfiguredApps ||
        !sameApps ||
        !sameExtras ||
        snapshot.structure !== this.structure ||
        !sameProbeRows(snapshot.apps, staged.apps) ||
        !sameProbeRows(snapshot.links, staged.links) ||
        !sameProbeRows(snapshot.extras, staged.extras);
      this.applyRefreshState({
        ...staged,
        loaded,
        extraUrls,
        structure: this.structure,
      });
      this.typesApps = loaded;
      for (const sources of new Set(loaded.map((app) => app.ownershipSources))) {
        if (sources) for (const file of sources) ownershipSources.add(file);
      }
      this.ownershipSources = ownershipSources;
      this.book.zips.clear();
      for (const [url, fact] of staged.zips) this.book.zips.set(url, fact);
      this.book.manifestFacts = staged.manifestFacts;
      if (!typeLinks) this.appliedGraph = this.workspaceGraph;
    } catch (error) {
      const toggledDuringProbe = this.structure !== structureAtProbe;
      this.applyRefreshState({
        ...snapshot,
        structure: toggledDuringProbe ? this.structure : snapshot.structure,
      });
      this.probeRunning = false;
      log.event("error", "refresh.failed", {
        ...safeError(error),
        ...failureFields,
        rolledBack: true,
        durationMs: Date.now() - started,
      });
      this.pathWarnings = seenWarnings;
      this.onRefreshFailed();
      if (
        publishedStructure ||
        toggledDuringProbe ||
        this.hasConfiguredApps !== hasConfiguredApps ||
        failureFields.reason === "duplicate-federation-name"
      ) {
        this.hasConfiguredApps = hasConfiguredApps;
        this.onChange();
      }
      throw error;
    }
    this.hasConfiguredApps = hasConfiguredApps;
    this.pathWarnings = seenWarnings;
    const probed = this.probeRunning;
    this.probeRunning = false;
    if (snapshot.loaded !== this.loaded) this.pruneMessages(snapshot.loaded);
    const renderStarted = Date.now();
    if (this.beforeRefreshChange(log, probed) || changed) this.onChange();
    logDuration(
      log,
      "refresh.completed",
      started,
      {
        apps: this.loaded.length,
        links: this.book.links.size,
        extras: this.extraUrls.length,
        renderMs: Date.now() - renderStarted,
      },
      source === "timer" ? "debug" : "info",
    );
  }

  prepareDiscovery(log = this.log.operation("startup")): string[] | Promise<string[]> {
    this.preparedDiscovery = undefined;
    const current = this.ports.readSettings();
    const roots = this.ports.roots();
    const accept = (snapshot: DiscoverySnapshot) => {
      this.preparedDiscovery = snapshot;
      return discoveredNames(snapshot);
    };
    return this.ports.prepareDiscovery
      ? this.ports.prepareDiscovery(roots, current, log).then(accept)
      : accept(prepareDiscoverySnapshot(roots, current, this.ports.scan, log));
  }

  async discover(log = this.log.operation("discovery"), onAppsReady?: () => void): Promise<void> {
    const started = Date.now();
    let failureFields: LogFields = {};
    log.event("info", "discovery.started");
    try {
      const readDiscoverySettings = () => {
        const settings = this.ports.readSettings();
        if (!this.workspaceGraph || settings.apps !== undefined) return settings;
        return {
          ...settings,
          apps: this.workspaceGraph.overrides,
        };
      };
      const current = readDiscoverySettings();
      const roots = this.ports.roots();
      if (new Set(roots.map((root) => root.name)).size !== roots.length) {
        failureFields = { reason: "duplicate-workspace-folder-name" };
        throw new Error("workspace folder names must be unique");
      }
      if (this.ports.graph) await this.ports.graph.prepare(roots);
      const prepared = this.preparedDiscovery;
      this.preparedDiscovery = undefined;
      const key = discoveryKey(roots, current);
      const plan = this.ports.planDiscovery
        ? await this.ports.planDiscovery(roots, current, prepared, log)
        : planDiscovery(roots, current, prepared, this.ports.scan, log);
      if ("duplicateName" in plan) {
        failureFields = { reason: "duplicate-federation-name", app: plan.duplicateName };
        throw new Error(`duplicate federation name: ${plan.duplicateName}`);
      }
      if (key !== discoveryKey(this.ports.roots(), readDiscoverySettings()))
        throw new Error("Workspace settings changed during Discover");
      if ((plan.apps || this.ports.graph) && !discoveryFilesAreCurrent(plan.cache))
        throw new Error("Workspace config files changed during Discover");
      if (this.ports.graph) {
        await this.ports.graph.publish(
          roots,
          current,
          plan.apps ?? current.apps ?? {},
          plan.cache,
          () =>
            key === discoveryKey(this.ports.roots(), readDiscoverySettings()) &&
            discoveryFilesAreCurrent(plan.cache),
          log,
        );
      } else if (plan.apps) await this.ports.writeApps(plan.apps);
      await this.refresh("discovery", log, { discovery: plan.cache, onAppsReady });
      log.event("info", "discovery.completed", {
        apps: this.loaded.length,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      log.event("error", "discovery.failed", { ...safeError(error), ...failureFields });
      throw error;
    }
  }

  relabel(next: DashboardTerms): void {
    this.terms = next;
    this.onChange();
  }

  setStructure(next: DashboardStructure): void {
    const structure = next === "flat" ? "flat" : "tree";
    if (this.structure === structure) return;
    this.structure = structure;
    this.onChange();
  }

  setFlatSort(sort: DashboardSort): void {
    if (this.flatSort === sort) return;
    this.flatSort = sort;
    if (this.structure === "flat") this.onChange();
  }

  refetch(linkId: string): boolean {
    const accepted = beginRefetch(this.pending, linkId);
    if (accepted) {
      this.refetchErrors.delete(linkId);
      this.onChange();
    }
    return accepted;
  }

  releaseRefetch(linkId: string): void {
    endRefetch(this.pending, linkId);
    this.onChange();
  }

  failRefetch(linkId: string): void {
    this.refetchErrors.add(linkId);
    endRefetch(this.pending, linkId);
    this.onChange();
  }

  noteScriptMissing(name: string): void {
    this.scriptGaps.add(name);
    this.onChange();
  }

  clearScriptMissing(name: string): void {
    if (this.scriptGaps.delete(name)) this.onChange();
  }

  noteRebuildError(name: string, message: string): void {
    this.rebuildErrors.set(name, message);
    this.onChange();
  }

  clearRebuildError(name: string): void {
    if (!this.rebuildErrors.delete(name)) return;
    this.onChange();
  }

  private captureRefreshState(): {
    apps: Map<string, ProbeResult>;
    links: Map<string, LinkProbeResult>;
    extras: Map<string, ArtifactProbe>;
    loaded: LocalApp[];
    extraUrls: string[];
    structure: DashboardStructure;
  } {
    return {
      apps: new Map(this.book.apps),
      links: new Map(this.book.links),
      extras: new Map(this.book.extras),
      loaded: this.loaded,
      extraUrls: [...this.extraUrls],
      structure: this.structure,
    };
  }

  private pruneMessages(previous: readonly LocalApp[]): void {
    const identity = (app: LocalApp) =>
      JSON.stringify([
        app.folder,
        app.configFile,
        app.buildConfigFile,
        app.launchFolder,
        app.typesFolder,
      ]);
    const oldApps = new Map(previous.map((app) => [app.name, identity(app)]));
    const retained = new Set(
      this.loaded.filter((app) => oldApps.get(app.name) === identity(app)).map((app) => app.name),
    );
    for (const name of this.scriptGaps) if (!retained.has(name)) this.scriptGaps.delete(name);
    for (const name of this.rebuildErrors.keys())
      if (!retained.has(name)) this.rebuildErrors.delete(name);
    const oldLinks = new Map(linksOf(previous).map((link) => [remoteLinkKey(link), link.url]));
    const active = new Set(
      linksOf(this.loaded)
        .filter(
          (link) =>
            retained.has(link.consumer) &&
            oldLinks.get(remoteLinkKey(link)) === link.url &&
            (!oldApps.has(link.remoteName) || retained.has(link.remoteName)),
        )
        .map(remoteLinkKey),
    );
    for (const messages of [this.pending, this.refetchErrors]) {
      for (const id of messages) if (!active.has(id)) messages.delete(id);
    }
  }

  private applyRefreshState(snapshot: {
    apps: Map<string, ProbeResult>;
    links: Map<string, LinkProbeResult>;
    extras: Map<string, ArtifactProbe>;
    loaded: LocalApp[];
    extraUrls: string[];
    structure: DashboardStructure;
  }): void {
    this.book.apps.clear();
    for (const [key, value] of snapshot.apps) this.book.apps.set(key, value);
    this.book.links.clear();
    for (const [key, value] of snapshot.links) this.book.links.set(key, value);
    this.book.extras.clear();
    for (const [key, value] of snapshot.extras) this.book.extras.set(key, value);
    this.loaded = snapshot.loaded;
    this.extraUrls = snapshot.extraUrls;
    this.structure = snapshot.structure;
  }

  actionFor(node: unknown, render = false) {
    return resolveRowAction(
      node,
      this.loaded,
      this.extraUrls,
      render ? this.renderTypesDirectory : undefined,
    );
  }

  nodes(): DashboardNode[] {
    return dashboardNodes(this);
  }

  problemDrafts(settingsFile: string | null): ProblemDraft[] {
    return dashboardProblemDrafts(this, settingsFile);
  }
}
