import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import * as vscode from "./support/vscode.ts";
import {
  createConfirmationStore,
  readInstalledEvidence,
  sourceIdentity,
} from "../src/entities/federated-types/index.ts";
import { appProbeId } from "../src/entities/microfrontend/index.ts";
import { terms } from "../src/shared/config/index.ts";
import { shellQuote } from "../src/shared/lib/shell.ts";
import type { LogContext, LogFields } from "../src/shared/models/logging.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "vscode")
      return { url: new URL("./support/vscode.ts", import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { MfDashboardProvider } = await import("../src/widgets/mf-dashboard-tree/models/provider.ts");

function fixture(t: TestContext, automatic = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mf-manual-check-")));
  const options = {
    automatic,
    interval: 5000,
    portOpen: true,
    version: "first",
    lastModified: true,
    zipAgeMs: -60_000,
    rebuildCommand: "",
    typesSettleMs: 15_000,
  };
  const definitions = [
    {
      name: "studio",
      port: 4500,
      remotes: {
        paint: "palette@http://localhost:4501/mf-manifest.json",
        track: "timeline@http://localhost:4502/mf-manifest.json",
      },
    },
    {
      name: "editor",
      port: 4503,
      remotes: { paint: "palette@http://localhost:4501/mf-manifest.json" },
    },
    { name: "palette", port: 4501, remotes: {} },
    { name: "timeline", port: 4502, remotes: {} },
  ];
  const archive = new Uint8Array([0x50, 0x4b, 3, 4, 7, 8, 9]);
  const zipHash = createHash("sha256").update(archive).digest("hex");
  const store = createConfirmationStore();
  const typesFile = (name: string, alias: string) =>
    path.join(root, name, "@mf-types", alias, "index.d.ts");
  const sourceFile = (name: string) => path.join(root, name, "src", "component.ts");
  for (const definition of definitions) {
    const dir = path.join(root, definition.name);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(sourceFile(definition.name), "export const revision = 1;");
    fs.writeFileSync(
      path.join(dir, "rsbuild.config.ts"),
      `export default defineConfig({server:{port:${definition.port}},plugins:[pluginModuleFederation(${JSON.stringify({ name: definition.name, dts: true, manifest: true, remotes: definition.remotes })})]});`,
    );
    for (const [alias, value] of Object.entries(definition.remotes)) {
      const file = typesFile(definition.name, alias);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "export type Revision = 1;");
      const [remoteName, ...url] = value.split("@");
      store.saveInstall(
        { consumer: definition.name, alias, remoteName, url: url.join("@") },
        readInstalledEvidence(path.dirname(file)).filesFingerprint!,
        zipHash,
      );
    }
  }
  Object.assign(vscode.workspace, {
    workspaceFolders: [{ name: "example", uri: vscode.Uri.file(root) }],
  });
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    async update() {},
    inspect: () => ({
      workspaceValue: Object.fromEntries(
        definitions.map((definition) => [definition.name, { path: definition.name }]),
      ),
    }),
    get: (key: string) => {
      if (key === "probeIntervalMs") return options.interval;
      if (key === "types.autoCheck") return options.automatic;
      if (key === "structure") return "tree";
      if (key === "commands.rebuildTypes") return options.rebuildCommand;
      if (key === "typesSettleMs") return options.typesSettleMs;
    },
  }));
  t.mock.method(net, "connect", () => {
    const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
    queueMicrotask(() => socket.emit(options.portOpen ? "connect" : "error", new Error("closed")));
    return socket as unknown as net.Socket;
  });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith(".json"))
      return Response.json({
        metaData: {
          publicPath: `${new URL(url).origin}/`,
          types: { zip: "types.zip" },
          buildInfo: { buildVersion: options.version },
        },
      });
    return new Response(archive, {
      headers: options.lastModified
        ? { "last-modified": new Date(Date.now() - options.zipAgeMs).toUTCString() }
        : undefined,
    });
  });
  const evidenceEvents: { event: string; fields: LogFields | undefined }[] = [];
  const log: LogContext = {
    operation: () => log,
    event: (_level, event, fields) => {
      evidenceEvents.push({ event, fields: typeof fields === "function" ? fields() : fields });
    },
  };
  const work = (kind: "sources" | "types", target: string, field: "reads" | "scans") =>
    evidenceEvents.reduce(
      (total, entry) =>
        total +
        (entry.event.startsWith(`fingerprint.${kind}.`) &&
        (entry.fields?.folder === target || entry.fields?.path === target)
          ? Number(entry.fields?.[field] ?? 0)
          : 0),
      0,
    );
  const reads = t.mock.method(fs, "readFileSync");
  const scans = t.mock.method(fs, "readdirSync");
  const sourceReads = (name: string) =>
    reads.mock.calls.filter((call) => String(call.arguments[0]) === sourceFile(name)).length +
    work("sources", path.join(root, name), "reads");
  const typeReads = (name: string, alias: string) =>
    reads.mock.calls.filter((call) => String(call.arguments[0]) === typesFile(name, alias)).length +
    work("types", path.dirname(typesFile(name, alias)), "reads");
  const typeScans = (name: string, alias: string) =>
    scans.mock.calls.filter(
      (call) => String(call.arguments[0]) === path.dirname(typesFile(name, alias)),
    ).length + work("types", path.dirname(typesFile(name, alias)), "scans");
  const heavyScans = () =>
    scans.mock.calls.filter((call) =>
      /[/\\](?:src|@mf-types)(?:[/\\]|$)/.test(String(call.arguments[0])),
    ).length;
  const provider = new MfDashboardProvider(() => terms, store, undefined, log);
  t.after(() => {
    provider.dispose();
    Reflect.deleteProperty(vscode.workspace, "workspaceFolders");
    fs.rmSync(root, { recursive: true, force: true });
  });
  const row = (name = "studio") => provider.getChildren().find((node) => node.name === name)!;
  const zipRequests = () => requests.filter((url) => url.endsWith(".zip"));
  return {
    root,
    store,
    zipHash,
    options,
    provider,
    requests,
    row,
    sourceReads,
    sourceScans: (name: string) => work("sources", path.join(root, name), "scans"),
    typeReads,
    typeScans,
    heavyScans,
    zipRequests,
    sourceFile,
    typesFile,
  };
}

test("autoCheck false keeps ports and manifests live without type scans, ZIP requests or save checks", async (t) => {
  const f = fixture(t);
  await f.provider.refresh("startup");
  const before = f.requests.length;
  assert.ok(before > 0);
  const link = f.row().children[0];
  assert.doesNotMatch(link.description, /@mf-types|not checked/);
  assert.equal(f.provider.typeDetails(link.linkId!)?.status, "unchecked");
  assert.ok(f.provider.getTreeItem(f.row()).contextValue?.includes("check-types"));
  await f.provider.fileSaved(f.sourceFile("palette"));
  await f.provider.refresh("timer");
  f.options.version = "second";
  await f.provider.refresh("settings");
  assert.equal(f.provider.session.book.apps.get(appProbeId("palette"))?.buildVersion, "second");
  f.options.portOpen = false;
  await f.provider.refresh("timer");
  assert.equal(f.provider.session.book.apps.get(appProbeId("palette"))?.portOpen, false);
  assert.ok(f.requests.length > before);
  assert.deepEqual(f.zipRequests(), []);
  assert.equal(f.heavyScans(), 0);
  assert.equal(f.sourceReads("palette"), 0);
  assert.equal(f.typeReads("studio", "paint"), 0);
});

test("zero interval cancels polling and checks only on demand, even with automatic types enabled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, true);
  f.provider.armProbe();
  f.options.interval = 0;
  f.provider.armProbe();
  f.provider.typesSettingsChanged();
  const probes = t.mock.method(f.provider.session["ports"], "probe");
  for (const source of ["startup", "settings", "graph", "timer"]) await f.provider.refresh(source);
  assert.equal(f.row().kind, "unchecked");
  await f.provider.fileSaved(f.sourceFile("palette"));
  t.mock.timers.tick(60_000);
  await f.provider["run"](async () => {});
  assert.equal(probes.mock.callCount(), 0);
  assert.equal(f.sourceScans("palette"), 0);
  await f.provider.refresh();
  assert.equal(probes.mock.callCount(), 1);
  assert.equal(f.row().kind, "listen");
  f.options.portOpen = false;
  await f.provider.refresh("graph");
  assert.equal(f.row().kind, "listen");
  assert.equal(probes.mock.callCount(), 1);
  await f.provider.checkTypes(f.row());
  assert.equal(f.row().kind, "silent");
  f.options.interval = 1000;
  f.provider.armProbe();
  t.mock.timers.tick(1000);
  await f.provider["run"](async () => {});
  assert.equal(probes.mock.callCount(), 3);
});

test("identical probes retain tree rows and diagnostics until visible results change", async (t) => {
  const f = fixture(t);
  await f.provider.refresh("startup");
  const roots = f.provider.getChildren();
  const builds = t.mock.method(f.provider.session, "nodes");
  const diagnostics = t.mock.method(f.provider["diagnostics"], "set");
  const changes = t.mock.fn();
  f.provider.onDidChangeTreeData(changes);
  const stats = t.mock.method(fs, "statSync");
  await f.provider.refresh("timer");
  assert.equal(builds.mock.callCount(), 0);
  assert.equal(changes.mock.callCount(), 0);
  assert.equal(diagnostics.mock.callCount(), 0);
  assert.ok(!stats.mock.calls.some(({ arguments: [file] }) => String(file).includes("@mf-types")));
  assert.equal(f.provider.getChildren(), roots);
  f.options.version = "next";
  await f.provider.refresh("timer");
  assert.equal(changes.mock.callCount(), 1);
  assert.equal(builds.mock.callCount(), 1);
  assert.match(f.row().description, /next/);
  f.options.portOpen = false;
  await f.provider.refresh("timer");
  assert.equal(f.row().kind, "silent");
});

test("manual mode clears stale observations after a successful rebuild without probing", async (t) => {
  const f = fixture(t);
  f.options.interval = 0;
  f.options.zipAgeMs = 60_000;
  f.options.typesSettleMs = 0;
  f.options.rebuildCommand = `${shellQuote(process.execPath)} --version`;
  const sourceSavedAt = new Date(Date.now() - 30_000);
  fs.utimesSync(f.sourceFile("palette"), sourceSavedAt, sourceSavedAt);
  await f.provider.refresh();
  const palette = f.row().children.find((node) => node.name === "palette")!;
  const timeline = f.row().children.find((node) => node.name === "timeline")!;
  assert.match(palette.contextValue, /^stale\b/);
  const unaffected = f.provider.typeDetails(timeline.linkId!);
  assert.ok(unaffected?.checkedAt);
  const probe = t.mock.method(f.provider.session["ports"], "probe");
  await f.provider.rebuild(palette);
  assert.equal(f.store.generation("palette")?.zipHash, f.zipHash);
  assert.doesNotMatch(f.provider.findRow(palette.id)?.contextValue ?? "", /^stale\b/);
  assert.equal(f.provider.typeDetails(palette.linkId!)?.status, "unchecked");
  assert.equal(f.provider.typeDetails(palette.linkId!)?.checkedAt, undefined);
  assert.deepEqual(f.provider.typeDetails(timeline.linkId!), unaffected);
  assert.equal(probe.mock.callCount(), 0);
});

test("repeated type checks update their timestamp without rebuilding unchanged rows", async (t) => {
  const f = fixture(t);
  await f.provider.refresh();
  const link = f.row().children[0];
  const firstCheck = f.provider.typeDetails(link.linkId!)!.checkedAt!;
  const builds = t.mock.method(f.provider.session, "nodes");
  t.mock.method(Date, "now", () => firstCheck + 5000);
  await f.provider.refresh();
  assert.equal(f.provider.typeDetails(link.linkId!)?.checkedAt, firstCheck + 5000);
  assert.equal(builds.mock.callCount(), 0);
  fs.writeFileSync(f.typesFile("studio", "paint"), "export type Changed = true;");
  await f.provider.refresh();
  assert.equal(builds.mock.callCount(), 1);
});

test("a burst of source saves refreshes only the changed producer once", async (t) => {
  const f = fixture(t, true);
  await f.provider.refresh("startup");
  const changed = f.sourceScans("palette");
  const unrelated = f.sourceScans("timeline");
  const unrelatedTypes = f.typeScans("studio", "track");
  fs.writeFileSync(f.sourceFile("palette"), "export const revision = 222;");
  await Promise.all(Array.from({ length: 3 }, () => f.provider.fileSaved(f.sourceFile("palette"))));
  assert.equal(f.sourceScans("palette"), changed + 1);
  assert.equal(f.sourceScans("timeline"), unrelated);
  assert.equal(f.typeScans("studio", "track"), unrelatedTypes);
});

test("manual checks retain external type results before Details is opened", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.root, "palette", "rsbuild.config.ts"));
  await f.provider.refresh("startup");
  assert.equal(
    f.provider.session.loaded.some(({ name }) => name === "palette"),
    false,
  );
  const selected = f.row().children.find((node) => node.name === "palette")!;
  const otherConsumer = f.row("editor").children.find((node) => node.name === "palette")!;

  await f.provider.checkTypes(selected);
  assert.ok(f.zipRequests().length > 0);
  assert.equal(f.provider.typeDetails(selected.linkId!)?.archiveMatch, "matches");
  assert.equal(f.provider.typeDetails(otherConsumer.linkId!)?.status, "unchecked");

  await f.provider.refresh();
  assert.equal(f.provider.typeDetails(otherConsumer.linkId!)?.archiveMatch, "matches");
  await f.provider.refresh("timer");
  assert.equal(f.provider.typeDetails(otherConsumer.linkId!)?.archiveMatch, "matches");
});

test("manual checks inspect only the selected link or consumer and retain the dated snapshot", async (t) => {
  const f = fixture(t);
  await f.provider.refresh("startup");
  const selected = f.row().children.find((node) => node.name === "palette")!;
  await f.provider.checkTypes(selected);
  assert.ok(f.zipRequests().length > 0);
  assert.deepEqual([...new Set(f.zipRequests().map((url) => new URL(url).port))], ["4501"]);
  assert.ok(f.sourceReads("palette") > 0);
  assert.equal(f.sourceReads("timeline"), 0);
  assert.ok(f.typeScans("studio", "paint") > 0);
  assert.equal(f.typeScans("studio", "track"), 0);
  assert.equal(f.typeScans("editor", "paint"), 0);
  const checkedAt = f.provider.typeDetails(selected.linkId!)?.checkedAt;
  assert.ok(checkedAt);
  const counts = [
    f.sourceReads("palette"),
    f.typeReads("studio", "paint"),
    f.heavyScans(),
    f.zipRequests().length,
  ];
  fs.writeFileSync(f.sourceFile("palette"), "export const revision = 22;");
  fs.writeFileSync(f.typesFile("studio", "paint"), "export type Revision = 22;");
  await f.provider.fileSaved(f.sourceFile("palette"));
  await f.provider.refresh("timer");
  assert.equal(f.provider.typeDetails(selected.linkId!)?.checkedAt, checkedAt);
  assert.deepEqual(
    [
      f.sourceReads("palette"),
      f.typeReads("studio", "paint"),
      f.heavyScans(),
      f.zipRequests().length,
    ],
    counts,
  );
  await f.provider.checkTypes(f.row());
  assert.ok(f.sourceReads("timeline") > 0);
  assert.ok(f.typeScans("studio", "track") > 0);
  assert.equal(f.typeScans("editor", "paint"), 0);
  const checked = f.row().children.find((node) => node.name === "palette")!;
  assert.equal(checked.kind, "listen");
  assert.match(checked.contextValue, /^unfetched\b/);
  const requests = f.requests.length;
  await f.provider.checkTypes({ ...f.row(), id: "app:not-configured" });
  assert.equal(f.requests.length, requests);
  await f.provider.refresh();
  assert.ok(
    f.typeScans("editor", "paint") > 0,
    "the main Refresh command explicitly checks all types",
  );
});

test("a scoped check includes generation dependency ZIPs without Last-Modified", async (t) => {
  const f = fixture(t);
  f.options.lastModified = false;
  const config = path.join(f.root, "palette", "rsbuild.config.ts");
  fs.writeFileSync(
    config,
    fs
      .readFileSync(config, "utf8")
      .replace(
        '"remotes":{}',
        '"remotes":{"clock":"timeline@http://localhost:4502/mf-manifest.json"}',
      ),
  );
  await f.provider.refresh("startup");
  const producer = f.provider.session.loaded.find((app) => app.name === "palette")!;
  f.store.saveGeneration(
    producer.name,
    sourceIdentity(producer.folder, producer.tsconfig, producer.typesFolder).fingerprint,
    f.zipHash,
    { timeline: f.zipHash },
  );
  const link = {
    consumer: "studio",
    alias: "paint",
    remoteName: "palette",
    url: "http://localhost:4501/mf-manifest.json",
  };
  await f.provider.refresh();
  assert.equal(f.provider.session.typesForLink(link), "ok");
  assert.equal(f.provider.session.book.apps.get(appProbeId("palette"))?.zipMtime, null);
  const before = [
    f.sourceReads("timeline"),
    f.typeScans("studio", "track"),
    f.typeScans("editor", "paint"),
    f.typeScans("palette", "clock"),
  ];
  const downloads = f.zipRequests().length;
  await f.provider.checkTypes(f.row().children.find((node) => node.name === "palette")!);
  assert.equal(f.provider.session.typesForLink(link), "ok");
  assert.equal(f.provider.session.book.apps.get(appProbeId("timeline"))?.zipHash, f.zipHash);
  assert.deepEqual(
    [
      ...new Set(
        f
          .zipRequests()
          .slice(downloads)
          .map((url) => new URL(url).port),
      ),
    ].sort(),
    ["4501", "4502"],
  );
  assert.deepEqual(
    [
      f.sourceReads("timeline"),
      f.typeScans("studio", "track"),
      f.typeScans("editor", "paint"),
      f.typeScans("palette", "clock"),
    ],
    before,
  );
});

test("enabling autoCheck hides the button and disabling it cancels pending source checks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, true);
  await f.provider.refresh("startup");
  assert.equal(f.provider.getTreeItem(f.row()).contextValue?.includes("check-types"), false);
  assert.ok(f.zipRequests().length > 0);
  await f.provider.fileSaved(f.sourceFile("palette"));
  f.options.automatic = false;
  f.provider.typesSettingsChanged();
  assert.ok(f.provider.getTreeItem(f.row()).contextValue?.includes("check-types"));
  const scans = f.heavyScans();
  t.mock.timers.tick(15_000);
  f.provider.getChildren();
  assert.equal(f.heavyScans(), scans);
  const downloads = f.zipRequests().length;
  await f.provider.refresh("timer");
  assert.equal(f.zipRequests().length, downloads);
  f.options.automatic = true;
  f.provider.typesSettingsChanged();
  await f.provider.refresh("settings");
  assert.ok(f.zipRequests().length > downloads);
  assert.equal(f.provider.getTreeItem(f.row()).contextValue?.includes("check-types"), false);
});

test("manual targets use current config URLs and include newly added consumer remotes", async (t) => {
  const f = fixture(t);
  await f.provider.refresh("startup");
  const link = f.row().children.find((node) => node.name === "palette")!;
  await f.provider.checkTypes(link);
  const { zips } = f.provider.session.book;
  assert.ok(zips.has("http://localhost:4501/types.zip"));
  const config = path.join(f.root, "studio", "rsbuild.config.ts");
  fs.writeFileSync(
    config,
    fs.readFileSync(config, "utf8").replace("localhost:4501", "localhost:45111"),
  );
  await f.provider.checkTypes(link);
  assert.ok(f.zipRequests().includes("http://localhost:45111/types.zip"));
  assert.ok(zips.has("http://localhost:4501/types.zip"));
  assert.ok(zips.has("http://localhost:45111/types.zip"));
  const app = f.row();
  const editor = path.join(f.root, "editor", "rsbuild.config.ts");
  fs.writeFileSync(
    editor,
    fs.readFileSync(editor, "utf8").replace("localhost:4501", "localhost:45111"),
  );
  fs.writeFileSync(
    config,
    fs
      .readFileSync(config, "utf8")
      .replace(
        '"remotes":{',
        '"remotes":{"preview":"palette@http://localhost:45112/mf-manifest.json",',
      ),
  );
  await f.provider.checkTypes(app);
  assert.ok(f.zipRequests().includes("http://localhost:45112/types.zip"));
  assert.equal(zips.has("http://localhost:4501/types.zip"), false);
});

test("a failed manual refresh retains the previous type result and check time", async (t) => {
  const f = fixture(t);
  await f.provider.refresh("startup");
  await f.provider.checkTypes(f.row().children.find((node) => node.name === "palette")!);
  const previous = f.row().children.find((node) => node.name === "palette")!;
  t.mock.method(f.provider.session["ports"], "probe", async () => {
    throw new Error("probe failed");
  });
  await assert.rejects(() => f.provider.checkTypes(f.row()), /probe failed/);
  assert.deepEqual(
    f.row().children.find((node) => node.name === "palette"),
    previous,
  );
});

test("the manual check is localized and appears in the context menu only when autoCheck is false", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const setting = pkg.contributes.configuration.properties["mf-dashboard.types.autoCheck"];
  assert.equal(setting.default, false);
  assert.equal(setting.type, "boolean");
  const item = pkg.contributes.menus["view/item/context"].find(
    (item: { command: string }) => item.command === "mf-dashboard.checkTypes",
  );
  assert.match(item.when, /config\.mf-dashboard\.types\.autoCheck == false/);
  assert.match(item.when, /check-types/);
  assert.equal(item.group, "1_types@1");
  for (const file of ["package.nls.json", "package.nls.ru.json"]) {
    const strings = JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    assert.ok(strings["configuration.types.autoCheck"]);
    assert.ok(strings["command.checkTypes"]);
  }
});
