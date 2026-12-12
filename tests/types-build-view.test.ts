import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import * as vscode from "./support/vscode.ts";
import { localApp } from "./support/app.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "vscode") {
      return { url: new URL("./support/vscode.ts", import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { TypesBuildView } = await import("../src/app/lib/types-build-view.ts");

test("cached archives and unchanged installed types have distinct labels", async (t) => {
  const builtAt = new Date(2025, 0, 5, 14, 32, 1).getTime();
  const day = 24 * 60 * 60 * 1_000;
  const reusedAt = builtAt + 60 * 60 * 1_000;
  let now = reusedAt;
  t.mock.method(Date, "now", () => now);
  const time = new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
    hourCycle: "h23",
  });
  const shortTime = time.format(builtAt);
  const cacheTime = time.format(reusedAt);
  const shortDateTime = new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(reusedAt);
  const dateTime = new Intl.DateTimeFormat(undefined, {
    dateStyle: "long",
    timeStyle: "medium",
    hourCycle: "h23",
  });
  const fullDate = dateTime.format(builtAt);
  const view = new TypesBuildView(
    {
      apps: [
        { app: "catalog", status: "current" },
        { app: "legacy", status: "cached", builtAt },
        {
          app: "shared",
          status: "cached",
          builtAt,
          reusedAt,
          cacheReason: "cache-hit",
          timings: {
            inputsMs: 250,
            compileMs: 0,
            zipMs: 10,
            dependencyTypesMs: 0,
            verifyMs: 0,
            totalMs: 1000,
          },
        },
      ],
    },
    (message, ...values) => message.replace(/\{(\d+)\}/g, (_match, i) => String(values[i])),
  );
  t.after(() => view.dispose());
  view.setWorkspace(
    [
      localApp("catalog", "/catalog", { generateTypes: false, consumeTypes: true }),
      localApp("legacy", "/legacy"),
      localApp("shared", "/shared"),
    ],
    "flat",
  );

  const [catalog, legacy, shared] = view.getChildren().map((row) => view.getTreeItem(row));
  assert.equal(catalog.description, "No rebuild needed");
  assert.equal(catalog.tooltip, undefined);
  assert.equal(legacy.description, "Reused from cache");
  assert.equal(legacy.tooltip, `Archive built at ${fullDate}`);
  assert.equal(shared.description, `Reused from cache · ${cacheTime}`);
  const cachedTooltip = [
    "Build inputs and the cached ZIP match the previous build.",
    `ZIP reused from cache at ${dateTime.format(reusedAt)}`,
    `Archive built at ${fullDate}`,
    "",
    "Build timings",
    "Build input check · 250 ms",
    "ZIP processing · 10 ms",
    `Total build time · ${new Intl.NumberFormat().format(1)} s`,
  ].join("\n");
  assert.equal(shared.tooltip, cachedTooltip);
  const sharedRow = view.getChildren()[2];
  now = reusedAt + day;
  assert.equal(view.getTreeItem(sharedRow).description, `Reused from cache · ${cacheTime}`);
  now += 1;
  assert.equal(view.getTreeItem(sharedRow).description, `Reused from cache · ${shortDateTime}`);
  assert.equal(view.getTreeItem(sharedRow).tooltip, cachedTooltip);
  now = builtAt + 5 * day;
  assert.equal(view.getTreeItem(sharedRow).description, `Reused from cache · ${shortDateTime}`);
  const report = t.mock.method(vscode.workspace, "openTextDocument");
  const reportHeader = [
    "@mf-types",
    "",
    "catalog — No rebuild needed",
    "",
    "legacy — Reused from cache",
    `Archive built at ${fullDate}`,
    "",
  ];
  await view.openReport();
  assert.deepEqual(report.mock.calls[0]?.arguments[0], {
    language: "plaintext",
    content: [...reportHeader, "shared — Reused from cache", cachedTooltip].join("\n"),
  });
  now = builtAt;
  view.update([
    {
      app: "shared",
      status: "rebuilt",
      builtAt,
      cacheReason: "inputs-changed",
      timings: { compileMs: 61_000, verifyMs: 300, dependencyTypesMs: 0, totalMs: 62_000 },
    },
  ]);
  assert.equal(view.getTreeItem(sharedRow).description, `Rebuilt · ${shortTime}`);
  const rebuiltTooltip = [
    "Build inputs changed.",
    `Archive built at ${fullDate}`,
    "",
    "Build timings",
    "Type generation · 1 min 1 s",
    "Result verification · 300 ms",
    "Total build time · 1 min 2 s",
  ].join("\n");
  assert.equal(view.getTreeItem(sharedRow).tooltip, rebuiltTooltip);
  await view.openReport();
  assert.deepEqual(report.mock.calls[1]?.arguments[0], {
    language: "plaintext",
    content: [...reportHeader, "shared — Rebuilt", rebuiltTooltip].join("\n"),
  });
});

test("the build tooltip explains when the compiler does not support ZIP caching", (t) => {
  const view = new TypesBuildView({ apps: [] }, (message) => message);
  t.after(() => view.dispose());
  view.setWorkspace([localApp("catalog", "/catalog")], "flat");
  const [row] = view.getChildren();
  const status = { app: "catalog", status: "rebuilt", cacheReason: "compiler-unverified" } as const;
  view.update([{ ...status, cacheDetail: "unsupported-compiler" }]);
  assert.equal(
    view.getTreeItem(row).tooltip,
    "ZIP caching is unavailable for this compiler configuration.",
  );
  view.update([{ ...status, cacheDetail: "compiler-failed" }]);
  assert.equal(view.getTreeItem(row).tooltip, "Could not verify the compiler inputs.");
  view.update([{ ...status, cacheDetail: "tspc-zip-inputs" }]);
  assert.equal(
    view.getTreeItem(row).tooltip,
    "Could not read the compiler inputs to verify the cached ZIP.",
  );
  view.update([{ ...status, cacheDetail: "tspc-zip-check-emit" }]);
  assert.equal(
    view.getTreeItem(row).tooltip,
    "Could not verify the retained declarations against the compiler output.",
  );
  view.update([{ ...status, cacheReason: "compiler-response-file" }]);
  assert.equal(
    view.getTreeItem(row).tooltip,
    "The compiler uses a response file, so ZIP caching is disabled.",
  );
  view.update([{ ...status, cacheReason: "sdk-context-unverified" }]);
  assert.equal(
    view.getTreeItem(row).tooltip,
    "Could not confirm that the SDK context is the application directory.",
  );
});

test("discovered apps can be rebuilt in either layout before the first workspace build", (t) => {
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  const link = (name: string, port: number) => ({
    name,
    alias: name,
    url: `http://localhost:${port}/mf-manifest.json`,
  });
  const apps = [
    localApp("shell", "/shell", {
      consumeTypes: true,
      remotes: [link("catalog", 4101), link("shared", 4102), link("external", 4103)],
    }),
    localApp("catalog", "/catalog", {
      settingsKey: "old-catalog",
      port: 4101,
      consumeTypes: true,
      remotes: [link("shared", 4102)],
    }),
    localApp("shared", "/shared", {
      port: 4102,
      consumeTypes: true,
      remotes: [link("catalog", 4101)],
    }),
  ];
  view.setWorkspace(apps, "tree");
  const [shell] = view.getChildren();
  assert.equal(view.getChildren().length, 1);
  assert.equal(view.getTreeItem(shell).description, "Not built yet");
  const [catalog, shared] = view.getChildren(shell);
  assert.equal(view.getChildren(shell).length, 2);
  assert.equal(view.getTreeItem(shell).collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
  assert.equal(
    view.getTreeItem(catalog).collapsibleState,
    vscode.TreeItemCollapsibleState.Collapsed,
  );
  const [nestedShared] = view.getChildren(catalog);
  assert.notEqual(view.getTreeItem(shared).id, view.getTreeItem(nestedShared).id);
  assert.deepEqual(view.getChildren(view.getChildren(nestedShared)[0]), []);
  const target = view.targetFor(catalog);
  assert.deepEqual(target, { app: "catalog", settingsKey: "old-catalog" });
  view.update([{ app: "shared", status: "failed", reason: "Compiler failed" }]);
  view.start(target);
  view.update([{ ...target!, status: "rebuilt" }]);
  assert.equal(view.finish().apps.length, 2);
  assert.equal(view.getTreeItem(shared).description, "Failed");
  assert.equal(view.getTreeItem(nestedShared).description, "Failed");
  const [reason] = view.getChildren(shared);
  assert.equal(view.targetFor(reason), undefined);
  view.setWorkspace(apps, "flat");
  assert.deepEqual(
    view.getChildren().map((row) => view.getTreeItem(row).label),
    ["catalog (old-catalog)", "shared", "shell"],
  );
  const [flatCatalog] = view.getChildren();
  assert.deepEqual(view.getChildren(flatCatalog), []);
  assert.deepEqual(view.targetFor(flatCatalog), target);
  view.setWorkspace([], "tree");
  assert.equal(view.targetFor(flatCatalog), undefined);
});

test("the types tree follows the workspace hierarchy even when a consumer uses a staging URL", (t) => {
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  view.setWorkspace(
    [
      localApp("catalog", "/catalog", { port: 4101 }),
      localApp("shell", "/shell", {
        consumeTypes: true,
        remotes: [
          { name: "catalog", alias: "catalog", url: "https://staging.example/mf-manifest.json" },
        ],
      }),
    ],
    "tree",
  );
  const [shell] = view.getChildren();
  assert.equal(view.getChildren().length, 1);
  assert.equal(view.getTreeItem(shell).label, "shell");
  const [catalog] = view.getChildren(shell);
  assert.equal(view.getTreeItem(catalog).label, "catalog");
  assert.equal(view.targetFor(catalog)?.app, "catalog");
});

test("the types tree expands the same dependencies in every branch", (t) => {
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  const app = (name: string, ...dependencies: string[]) =>
    localApp(name, `/${name}`, {
      consumeTypes: true,
      remotes: dependencies.map((name) => ({ name, alias: name, url: null })),
    });
  view.setWorkspace(
    [
      app("entry", "left", "right"),
      app("left", "bridge"),
      app("bridge", "shared"),
      app("right", "shared"),
      app("shared", "leaf"),
      app("leaf"),
    ],
    "tree",
  );
  const [entry] = view.getChildren();
  const [left, right] = view.getChildren(entry);
  const [bridge] = view.getChildren(left);
  const [first] = view.getChildren(bridge);
  const [second] = view.getChildren(right);
  const occurrences = [first, second];
  for (const row of occurrences) {
    assert.equal(view.getTreeItem(row).label, "shared");
    assert.equal(view.getTreeItem(row).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.deepEqual(view.targetFor(row), { app: "shared", settingsKey: undefined });
  }
  const events: unknown[] = [];
  view.onDidChangeTreeData((event) => events.push(event));
  view.update([{ app: "leaf", status: "running" }]);
  assert.deepEqual(events, []);
  const leaves = occurrences.map((row) => view.getChildren(row)[0]);
  assert.deepEqual(
    leaves.map((row) => view.getTreeItem(row).label),
    ["leaf", "leaf"],
  );
  assert.deepEqual(
    leaves.map((row) => view.getTreeItem(row).description),
    ["Updating", "Updating"],
  );
  assert.notEqual(view.getTreeItem(leaves[0]).id, view.getTreeItem(leaves[1]).id);
  assert.equal(view.getChildren(first)[0], leaves[0]);
  view.update([{ app: "leaf", status: "cached" }]);
  assert.deepEqual(events, [leaves]);
  assert.deepEqual(
    leaves.map((row) => view.getTreeItem(row).description),
    ["Reused from cache", "Reused from cache"],
  );
});

test("the types tree keeps its rows across identical probes and updates only the app occurrences", (t) => {
  const view = new TypesBuildView();
  const events: unknown[] = [];
  t.after(() => view.dispose());
  view.onDidChangeTreeData((event) => events.push(event));
  const catalog = localApp("catalog", "/catalog");
  const remotes = [
    { name: "catalog", alias: "catalog", url: "http://localhost:4100/mf-manifest.json" },
  ];
  const apps = [
    catalog,
    localApp("admin", "/admin", { remotes }),
    localApp("shell", "/shell", { remotes }),
  ];
  view.setWorkspace(apps, "tree");
  const roots = view.getChildren();
  const occurrences = roots.map((row) => view.getChildren(row)[0]);
  events.length = 0;
  view.setWorkspace(structuredClone(apps), "tree");
  assert.deepEqual(events, []);
  assert.equal(view.getChildren()[0], roots[0]);
  view.update([{ app: "catalog", status: "running" }]);
  assert.deepEqual(events, [occurrences]);
  assert.deepEqual(
    occurrences.map((row) => view.getTreeItem(row).description),
    ["Updating", "Updating"],
  );
});

test("build view can reopen the report and keeps compiler Problems until the next run", async (t) => {
  let entries: [vscode.Uri, vscode.Diagnostic[]][] = [];
  t.mock.method(vscode.languages, "createDiagnosticCollection", () => ({
    set(value: typeof entries) {
      entries = value;
    },
    clear() {
      entries = [];
    },
    dispose() {},
  }));
  const document = t.mock.method(vscode.workspace, "openTextDocument");
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  view.start();
  view.update([
    {
      app: "producer",
      status: "failed",
      reason: "Declaration emit failed",
      problems: [
        {
          file: "/apps/producer/source.ts",
          line: 7,
          column: 3,
          code: "TS2322",
          message: "Type mismatch",
        },
      ],
    },
    { app: "independent", status: "rebuilt" },
  ]);
  const snapshot = view.finish();
  assert.equal(entries[0][0].fsPath, "/apps/producer/source.ts");
  assert.deepEqual(entries[0][1][0].range.start, { line: 6, character: 2 });
  assert.equal(entries[0][1][0].code, "TS2322");
  assert.equal(entries[0][1][0].severity, vscode.DiagnosticSeverity.Error);
  const reopened = new TypesBuildView(snapshot);
  t.after(() => reopened.dispose());
  assert.deepEqual(
    reopened.getChildren().map((row) => reopened.getTreeItem(row).description),
    ["Rebuilt", "Failed"],
  );
  const children = reopened.getChildren(reopened.getChildren()[1]);
  const definition = reopened.getTreeItem(children[1]);
  assert.equal(definition.command?.command, "vscode.open");
  assert.equal(definition.command?.arguments?.[0].fsPath, "/apps/producer/source.ts");
  await reopened.openReport();
  const arg = document.mock.calls.at(-1)?.arguments[0] as unknown as { content: string };
  assert.match(arg.content, /producer — Failed[\s\S]*source.ts:7:3 TS2322 Type mismatch/);
  view.start();
  assert.deepEqual(entries, []);
});

test("the row action follows the workspace build plan for producers and consumers", (t) => {
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  const remote = { name: "producer", alias: "p", url: "http://localhost:4100/mf-manifest.json" };
  const consumer = { generateTypes: false, consumeTypes: true };
  const apps = [
    localApp("producer", "/producer"),
    localApp("consumer", "/consumer", { ...consumer, remotes: [remote] }),
    localApp("mixed", "/mixed", { consumeTypes: true, remotes: [remote] }),
    localApp("external", "/external", {
      ...consumer,
      remotes: [{ ...remote, url: "https://example.org/mf-manifest.json" }],
    }),
    localApp("disabled", "/disabled", {
      generateTypes: false,
      consumeTypes: false,
      remotes: [remote],
    }),
    localApp("empty", "/empty", { hasExposes: false }),
  ];
  view.setWorkspace(apps, "flat");
  const tasks = new Map([
    ["producer", "package"],
    ["consumer", "arrow-down"],
    ["mixed", "arrow-swap"],
  ]);
  for (const row of view.getChildren()) {
    const item = view.getTreeItem(row);
    const planned = tasks.get(String(item.label));
    assert.equal(view.targetFor(row) !== undefined, !!planned, String(item.label));
    assert.equal(item.contextValue === "typesBuildApp", !!planned, String(item.label));
    assert.deepEqual(item.iconPath, new vscode.ThemeIcon(planned ?? "circle-slash"));
    assert.ok(item.accessibilityInformation?.label.startsWith(`${item.label}, Not built yet, `));
    if (!planned) assert.equal(item.tooltip, "No types to update");
  }
  view.update([{ app: "consumer", status: "failed" }]);
  assert.deepEqual(view.getTreeItem(view.getChildren()[0]).iconPath, new vscode.ThemeIcon("error"));
});

test("an unreadable config matches its settings key in both layouts and a restored report", (t) => {
  const problem = {
    file: "/catalog/mf.config.ts",
    line: 2,
    column: 3,
    message: "Unexpected token",
  };
  const issue = {
    app: "legacy",
    status: "skipped" as const,
    reason: "Config syntax error",
    problems: [problem],
  };
  const apps = [
    localApp("shell", "/shell", {
      consumeTypes: true,
      remotes: [
        { name: "catalog", alias: "catalog", url: "http://localhost:4101/mf-manifest.json" },
      ],
    }),
    localApp("catalog", "/catalog", { settingsKey: "legacy", port: 4101 }),
  ];
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  view.setWorkspace(apps, "tree");
  view.update([issue]);
  const [nested] = view.getChildren(view.getChildren()[0]);
  assert.equal(view.getTreeItem(nested).description, "Skipped");
  const [reason, diagnostic] = view.getChildren(nested);
  assert.equal(view.getTreeItem(reason).label, issue.reason);
  assert.equal(view.getTreeItem(diagnostic).command?.command, "vscode.open");

  const restored = new TypesBuildView(view.finish());
  t.after(() => restored.dispose());
  restored.setWorkspace(apps, "flat");
  const [flat] = restored.getChildren();
  assert.equal(restored.getTreeItem(flat).label, "catalog (legacy)");
  assert.equal(restored.getTreeItem(flat).tooltip, issue.reason);
  restored.update([{ app: "previous-name", settingsKey: "legacy", status: "rebuilt" }]);
  assert.equal(restored.getTreeItem(flat).description, "Not built yet");
});

test("a build result for a changed federation name remains visible and has a distinct row id", (t) => {
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  view.setWorkspace([localApp("beta", "/beta", { settingsKey: "b" })], "tree");
  view.update([{ app: "alpha", settingsKey: "b", status: "skipped", reason: "Duplicate name" }]);
  const [current, conflict] = view.getChildren();
  const item = view.getTreeItem(conflict);
  assert.notEqual(item.id, view.getTreeItem(current).id);
  assert.equal(item.label, "alpha (b)");
  assert.equal(item.description, "Skipped");
  assert.equal(item.tooltip, "Duplicate name");
  assert.equal(view.targetFor(conflict), undefined);
});

test("a renamed app keeps its own status beside an invalid configuration with the same name", (t) => {
  const view = new TypesBuildView();
  t.after(() => view.dispose());
  view.start();
  view.update([{ app: "catalog", status: "skipped", reason: "Config syntax error" }]);
  view.update([{ app: "catalog", settingsKey: "old-catalog", status: "rebuilt" }]);
  const saved = view.finish();
  assert.equal(saved.apps.length, 2);
  view.relabel((message) => (message === "Skipped" ? "Пропущено" : message));
  const rows = view.getChildren().map((row) => view.getTreeItem(row));
  assert.deepEqual(
    rows.map(({ id, description }) => [id, description]),
    [
      ["types:catalog", "Пропущено"],
      ["types:old-catalog", "Rebuilt"],
    ],
  );
});

test("the restored build error follows the current panel language", async (t) => {
  const document = t.mock.method(vscode.workspace, "openTextDocument");
  const view = new TypesBuildView({ apps: [], error: "Disk coordination failed" });
  t.after(() => view.dispose());
  view.relabel((message, detail) =>
    message.startsWith("Could not update") ? `Ошибка сборки: ${detail}` : message,
  );
  assert.equal(
    view.getTreeItem(view.getChildren()[0]).tooltip,
    "Ошибка сборки: Disk coordination failed",
  );
  await view.openReport();
  const arg = document.mock.calls.at(-1)?.arguments[0] as unknown as { content: string };
  assert.match(arg.content, /Ошибка сборки: Disk coordination failed/);
});
