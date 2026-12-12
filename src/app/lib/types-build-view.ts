import * as vscode from "vscode";
import { appsByName, rootApps, type LocalApp } from "../../entities/microfrontend/index.ts";
import { workspaceTypesPlan, type RebuildAppStatus } from "../../features/rebuild-types/index.ts";
import type { SourceProblem } from "../../shared/models/source-problem.ts";

export type TypesBuildSnapshot = {
  apps: RebuildAppStatus[];
  error?: string;
  cancelled?: true;
};

type AppTarget = Pick<RebuildAppStatus, "app" | "settingsKey">;
type AppRow = AppTarget & { id?: string; children?: () => AppRow[]; expandByDefault?: boolean };
type Row = AppRow | { label: string; text?: string; problem?: SourceProblem };
type Translate = (message: string, ...args: (string | number)[]) => string;

export const TYPES_BUILD_VIEW = "mf-dashboard.typesBuild";

const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const archiveTime = new Intl.DateTimeFormat(undefined, { timeStyle: "short", hourCycle: "h23" });
const archiveShortDateTime = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const archiveDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "long",
  timeStyle: "medium",
  hourCycle: "h23",
});
const secondsFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const buildTimeLines = [
  ["prepareMs", "Preparation · {0}"],
  ["dependencyTypesMs", "Dependency types · {0}"],
  ["inputsMs", "Build input check · {0}"],
  ["compileMs", "Type generation · {0}"],
  ["zipMs", "ZIP processing · {0}"],
  ["verifyMs", "Result verification · {0}"],
  ["totalMs", "Total build time · {0}"],
] as const;

function formatBuildDuration(ms: number, t: Translate): string {
  if (ms < 1000) return t("{0} ms", ms);
  if (ms < 60_000) return t("{0} s", secondsFormat.format(ms / 1000));
  const seconds = Math.round(ms / 1000);
  return t("{0} min {1} s", Math.floor(seconds / 60), seconds % 60);
}

const cacheExplanations = {
  "cache-hit": "Build inputs and the cached ZIP match the previous build.",
  "cache-disabled": "ZIP caching is disabled in settings.",
  "forced-rebuild": "A rebuild was requested for this application.",
  "source-changed": "Application sources changed.",
  "inputs-changed": "Build inputs changed.",
  "no-confirmation": "There is no verified ZIP from a previous build.",
  "zip-path-changed": "The ZIP path changed.",
  "zip-changed": "The contents of the ZIP changed.",
  "zip-missing-or-invalid": "The ZIP is missing or invalid.",
  "api-types-changed": "The API declaration changed.",
  "api-types-missing-or-invalid": "The API declaration is missing or invalid.",
  "retained-types-changed": "Generated types on disk changed or are missing.",
  "compiler-unverified": "Could not verify the compiler inputs.",
  "custom-build-info": "A custom tsBuildInfoFile disables ZIP caching.",
  "compiler-response-file": "The compiler uses a response file, so ZIP caching is disabled.",
  "compiler-config-unverified": "Could not verify the compiler configuration for ZIP caching.",
  "sdk-context-unverified": "Could not confirm that the SDK context is the application directory.",
  "transformer-unverified": "Could not verify the TypeScript transformer inputs.",
  "extraction-unverified": "Could not verify all inputs for type extraction.",
  "retained-compiler-config": "Keeping the temporary compiler config disables ZIP caching.",
  "after-generate-hook": "A post-generation hook disables ZIP caching.",
  "custom-command": "Custom build commands always regenerate types.",
  "inputs-unavailable": "Could not read all build inputs.",
} satisfies Record<NonNullable<RebuildAppStatus["cacheReason"]>, string>;

function cacheExplanationFor(result: RebuildAppStatus) {
  if (result.cacheReason === "compiler-unverified") {
    switch (result.cacheDetail) {
      case "unsupported-compiler":
        return "ZIP caching is unavailable for this compiler configuration.";
      case "tspc-zip-inputs":
        return "Could not read the compiler inputs to verify the cached ZIP.";
      case "tspc-zip-check-emit":
        return "Could not verify the retained declarations against the compiler output.";
    }
  }
  return result.cacheReason && cacheExplanations[result.cacheReason];
}

function buildDetails(result: RebuildAppStatus, t: Translate): string[] {
  const details = result.reason ? [result.reason] : [];
  const cacheExplanation = cacheExplanationFor(result);
  if (cacheExplanation) details.push(t(cacheExplanation));
  if (result.status === "cached" && result.reusedAt !== undefined)
    details.push(t("ZIP reused from cache at {0}", archiveDateTime.format(result.reusedAt)));
  if (result.builtAt !== undefined)
    details.push(t("Archive built at {0}", archiveDateTime.format(result.builtAt)));
  const { timings } = result;
  if (timings) {
    const lines = buildTimeLines.flatMap(([phase, label]) => {
      const ms = timings[phase];
      return ms !== undefined && Number.isFinite(ms) && ms > 0
        ? [t(label, formatBuildDuration(ms, t))]
        : [];
    });
    if (lines.length) {
      if (details.length) details.push("");
      details.push(t("Build timings"), ...lines);
    }
  }
  return details;
}

function statusLabel(status: RebuildAppStatus["status"], t: Translate): string {
  switch (status) {
    case "queued":
      return t("Queued");
    case "running":
      return t("Updating");
    case "rebuilt":
      return t("Rebuilt");
    case "cached":
      return t("Reused from cache");
    case "current":
      return t("No rebuild needed");
    case "installed":
      return t("Installed");
    case "skipped":
      return t("Skipped");
    case "cancelled":
      return t("Cancelled");
    case "failed":
      return t("Failed");
    case "not-applicable":
      return t("No types to update");
  }
}

const icons = {
  queued: "clock",
  running: "sync~spin",
  rebuilt: "check",
  cached: "check",
  current: "check",
  installed: "check",
  skipped: "warning",
  cancelled: "circle-slash",
  failed: "error",
  "not-applicable": "circle-slash",
} satisfies Record<RebuildAppStatus["status"], string>;

const buildTasks = {
  generate: { icon: "package", tooltip: "Generates @mf-types for exposed modules." },
  install: { icon: "arrow-down", tooltip: "Installs @mf-types from dependencies." },
  both: { icon: "arrow-swap", tooltip: "Installs dependency types and generates @mf-types." },
} as const;

function position(problem: SourceProblem): vscode.Range {
  const line = problem.line - 1;
  const start = problem.column - 1;
  return new vscode.Range(line, start, line, start + 1);
}

function appLabel(app: AppTarget): string {
  return app.settingsKey && app.settingsKey !== app.app
    ? `${app.app} (${app.settingsKey})`
    : app.app;
}

export class TypesBuildView implements vscode.TreeDataProvider<Row>, vscode.Disposable {
  private readonly change = new vscode.EventEmitter<AppRow[] | void>();
  readonly onDidChangeTreeData = this.change.event;
  private readonly diagnostics = vscode.languages.createDiagnosticCollection(
    "mf-dashboard-types-build",
  );
  private readonly apps = new Map<string, RebuildAppStatus>();
  private loaded: readonly LocalApp[] = [];
  private workspaceKey = "[]";
  private structure: "flat" | "tree" = "tree";
  private roots: AppRow[] = [];
  private workspaceApps = new Map<string, LocalApp>();
  private tasksByApp = new Map<string, keyof typeof buildTasks>();
  private rowsByApp = new Map<string, AppRow[]>();
  private running = false;
  private cancelled = false;
  private error: string | undefined;
  private t: Translate;
  private onFirstRootRead?: () => void;

  constructor(
    previous?: TypesBuildSnapshot,
    t: Translate = vscode.l10n.t,
    onFirstRootRead?: () => void,
  ) {
    this.t = t;
    this.onFirstRootRead = onFirstRootRead;
    for (const app of previous?.apps ?? []) this.apps.set(app.settingsKey ?? app.app, app);
    this.error = previous?.error;
    this.cancelled = previous?.cancelled === true;
  }

  relabel(t: Translate): void {
    this.t = t;
    this.change.fire();
  }

  setWorkspace(loaded: readonly LocalApp[], structure: "flat" | "tree"): void {
    if (loaded === this.loaded && structure === this.structure) return;
    let topologyChanged = false;
    if (loaded !== this.loaded) {
      this.loaded = loaded;
      const key = JSON.stringify(
        loaded.map((app) => [
          app.name,
          app.settingsKey,
          app.generateTypes,
          app.consumeTypes,
          app.hasExposes,
          app.port,
          app.manifestPath,
          app.devManifestPath,
          app.remotes.map(({ name, alias, url }) => [name, alias, url]),
        ]),
      );
      topologyChanged = key !== this.workspaceKey;
      if (topologyChanged) {
        this.workspaceKey = key;
        this.workspaceApps = new Map(loaded.map((app) => [app.settingsKey ?? app.name, app]));
        this.tasksByApp = new Map(
          workspaceTypesPlan(loaded).order.map(({ app, generate, links }) => [
            app.name,
            generate ? (links.length ? "both" : "generate") : "install",
          ]),
        );
      }
    }
    if (!topologyChanged && structure === this.structure) return;
    this.structure = structure;
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of loaded) {
      if (names.has(name)) duplicates.add(name);
      names.add(name);
    }
    const byName = appsByName(loaded.filter((app) => !duplicates.has(app.name)));
    const rowsByApp = (this.rowsByApp = new Map<string, AppRow[]>());
    const build = (
      app: LocalApp,
      path: readonly string[],
      ancestors: readonly string[],
    ): AppRow => {
      const key = app.settingsKey ?? app.name;
      const dependencies =
        structure === "tree" && !ancestors.includes(app.name)
          ? app.remotes.flatMap(({ alias, name }) => {
              const child = byName.get(name);
              return child ? [{ alias, child }] : [];
            })
          : [];
      const root = ancestors.length === 0;
      const row: AppRow = {
        app: app.name,
        settingsKey: app.settingsKey,
        expandByDefault: root && dependencies.length > 0,
        id: root ? `types:${key}` : `types-link:${JSON.stringify(path)}`,
      };
      if (dependencies.length) {
        let children: AppRow[] | undefined;
        row.children = () => {
          if (children) return children;
          const nextAncestors = [...ancestors, app.name];
          return (children = dependencies.map(({ alias, child }) =>
            build(child, [...path, alias, child.settingsKey ?? child.name], nextAncestors),
          ));
        };
      }
      const rows = rowsByApp.get(key) ?? [];
      rows.push(row);
      rowsByApp.set(key, rows);
      return row;
    };
    this.roots = rootApps(loaded, byName, structure).map((app) =>
      build(app, [app.settingsKey ?? app.name], []),
    );
    this.change.fire();
  }

  targetFor(row?: Row): AppTarget | undefined {
    if (!row || !("app" in row)) return;
    const app = this.workspaceApps.get(row.settingsKey ?? row.app);
    if (app?.name === row.app && this.tasksByApp.has(app.name))
      return { app: app.name, settingsKey: app.settingsKey };
  }

  start(target?: AppTarget): void {
    const wasStopped = this.error !== undefined || this.cancelled;
    this.running = true;
    this.cancelled = false;
    this.error = undefined;
    if (target) {
      this.update([{ ...target, status: "queued" }], wasStopped);
      return;
    }
    this.apps.clear();
    this.diagnostics.clear();
    this.change.fire();
  }

  reset(): void {
    if (!this.apps.size && !this.error && !this.running && !this.cancelled) return;
    this.running = false;
    this.cancelled = false;
    this.error = undefined;
    this.apps.clear();
    this.diagnostics.clear();
    this.change.fire();
  }

  update(updates: readonly RebuildAppStatus[], rootsChanged = false): void {
    if (!updates.length) return;
    let changed = false;
    const rows: AppRow[] = [];
    for (const update of updates) {
      const key = update.settingsKey ?? update.app;
      const previous = this.apps.get(key);
      if (update.problems?.length || previous?.problems?.length) changed = true;
      const app = this.workspaceApps.get(key);
      if (
        app &&
        this.matchesResult(app.name, update) &&
        (!previous || this.matchesResult(app.name, previous))
      )
        rows.push(...(this.rowsByApp.get(key) ?? []));
      else rootsChanged = true;
      this.apps.set(key, update);
    }
    if (changed) this.publishProblems();
    if (rootsChanged || rows.length) this.change.fire(rootsChanged ? undefined : rows);
  }

  finish(error?: string, cancelled = false): TypesBuildSnapshot {
    this.running = false;
    this.error = error;
    this.cancelled = cancelled;
    for (const [key, app] of this.apps) {
      if (app.status === "queued" || app.status === "running") {
        this.apps.set(key, { ...app, status: cancelled ? "cancelled" : "skipped", reason: error });
      }
    }
    this.change.fire();
    return { apps: [...this.apps.values()], error, ...(cancelled && { cancelled: true }) };
  }

  getChildren(row?: Row): Row[] {
    if (!row) {
      if (this.loaded.length && this.onFirstRootRead) {
        this.onFirstRootRead();
        this.onFirstRootRead = undefined;
      }
      const apps = [...this.roots];
      for (const result of this.sortedApps()) {
        const key = result.settingsKey ?? result.app;
        const app = this.workspaceApps.get(key);
        if (!app) apps.push(result);
        else if (!this.matchesResult(app.name, result))
          apps.push({ ...result, id: `types-result:${key}` });
      }
      if (this.error)
        return [
          {
            label: this.t("Build stopped"),
            text: this.t("Could not update @mf-types: {0}", this.error),
          },
          ...apps,
        ];
      if (this.cancelled) return [{ label: this.t("@mf-types build cancelled") }, ...apps];
      if (this.running && !apps.length) return [{ label: this.t("Preparing @mf-types build…") }];
      return apps;
    }
    if (!("app" in row)) return [];
    const result = this.resultFor(row);
    return [
      ...(result?.reason ? [{ label: result.reason.split("\n")[0], text: result.reason }] : []),
      ...(result?.problems ?? []).map((problem) => ({ label: problem.message, problem })),
      ...(result?.installed ?? []).map((alias) => ({
        label: this.t("Installed @mf-types for {0}", alias),
      })),
      ...(row.children?.() ?? []),
    ];
  }

  getTreeItem(row: Row): vscode.TreeItem {
    if ("app" in row) {
      const result = this.resultFor(row);
      const target = this.targetFor(row);
      const task = target && this.tasksByApp.get(target.app);
      const planned = task && buildTasks[task];
      const label = appLabel(row);
      const item = new vscode.TreeItem(
        label,
        row.expandByDefault
          ? vscode.TreeItemCollapsibleState.Expanded
          : row.children || result?.reason || result?.problems?.length || result?.installed?.length
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None,
      );
      item.id = row.id ?? `types:${row.settingsKey ?? row.app}`;
      const description = result ? statusLabel(result.status, this.t) : this.t("Not built yet");
      // Older snapshots only know when the ZIP was built, not when it was reused.
      const statusTime = result?.status === "cached" ? result.reusedAt : result?.builtAt;
      item.description = description;
      item.iconPath = new vscode.ThemeIcon(
        result ? icons[result.status] : (planned?.icon ?? icons["not-applicable"]),
      );
      if (statusTime !== undefined) {
        const format = Date.now() - statusTime > ONE_DAY_MS ? archiveShortDateTime : archiveTime;
        item.description = `${description} · ${format.format(statusTime)}`;
      }
      item.tooltip = result
        ? buildDetails(result, this.t).join("\n") || undefined
        : this.t(planned?.tooltip ?? "No types to update");
      item.accessibilityInformation = {
        label: [label, item.description, item.tooltip].filter(Boolean).join(", "),
      };
      if (target) item.contextValue = "typesBuildApp";
      return item;
    }
    const item = new vscode.TreeItem(row.label);
    item.tooltip = row.text;
    if (row.problem) {
      const { file, line, column, message, code } = row.problem;
      item.description = `${vscode.workspace.asRelativePath(file)}:${line}:${column}`;
      item.tooltip = code ? `${code}: ${message}` : message;
      item.command = {
        command: "vscode.open",
        title: this.t("Open problem"),
        arguments: [vscode.Uri.file(file), { selection: position(row.problem) }],
      };
    }
    return item;
  }

  async openReport(): Promise<void> {
    const lines = [this.running ? this.t("Updating @mf-types") : "@mf-types"];
    if (this.error) lines.push(this.t("Could not update @mf-types: {0}", this.error));
    if (this.cancelled) lines.push(this.t("@mf-types build cancelled"));
    for (const app of this.sortedApps()) {
      lines.push(
        "",
        `${appLabel(app)} — ${statusLabel(app.status, this.t)}`,
        ...buildDetails(app, this.t),
      );
      for (const problem of app.problems ?? []) {
        lines.push(
          `${problem.file}:${problem.line}:${problem.column} ${problem.code ?? ""} ${problem.message}`.trim(),
        );
      }
      for (const alias of app.installed ?? [])
        lines.push(this.t("Installed @mf-types for {0}", alias));
    }
    if (!this.apps.size && !this.error) lines.push(this.t("No @mf-types build results yet."));
    const document = await vscode.workspace.openTextDocument({
      language: "plaintext",
      content: lines.join("\n"),
    });
    await vscode.window.showTextDocument(document, { preview: true });
  }

  private sortedApps(): RebuildAppStatus[] {
    return [...this.apps.values()].sort((a, b) => appLabel(a).localeCompare(appLabel(b)));
  }

  private resultFor(row: AppRow): RebuildAppStatus | undefined {
    const result = this.apps.get(row.settingsKey ?? row.app);
    return result && this.matchesResult(row.app, result) ? result : undefined;
  }

  private matchesResult(name: string, result: RebuildAppStatus): boolean {
    // An unreadable config is reported under its settings key, without a resolved federation name.
    return result.app === name || (result.status === "skipped" && result.settingsKey === undefined);
  }

  private publishProblems(): void {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    const seen = new Set<string>();
    for (const app of this.apps.values()) {
      for (const problem of app.problems ?? []) {
        const identity = JSON.stringify(problem);
        if (seen.has(identity)) continue;
        seen.add(identity);
        const diagnostic = new vscode.Diagnostic(
          position(problem),
          problem.message,
          vscode.DiagnosticSeverity.Error,
        );
        diagnostic.source = "MF Dashboard (@mf-types)";
        diagnostic.code = problem.code;
        const entries = byFile.get(problem.file) ?? [];
        entries.push(diagnostic);
        byFile.set(problem.file, entries);
      }
    }
    this.diagnostics.clear();
    this.diagnostics.set([...byFile].map(([file, entries]) => [vscode.Uri.file(file), entries]));
  }

  dispose(): void {
    this.diagnostics.dispose();
    this.change.dispose();
  }
}
