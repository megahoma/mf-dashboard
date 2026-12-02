import { createLogger } from "../src/shared/lib/logging.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localApp } from "./support/app.ts";
import net from "node:net";
import { EventEmitter } from "node:events";
import { createConfirmationStore } from "../src/entities/federated-types/index.ts";
import * as vscode from "./support/vscode.ts";
import { terms } from "../src/shared/config/index.ts";
import { shellQuote } from "../src/shared/lib/shell.ts";
import { zipFixture } from "./support/zip.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "vscode") {
      return { url: new URL("./support/vscode.ts", import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { ManifestDocuments } = await import("../src/features/open-manifest/models/documents.ts");
const { MfDashboardProvider } = await import("../src/widgets/mf-dashboard-tree/models/provider.ts");

function enableAutomaticTypeChecks(t: TestContext) {
  const getConfiguration = vscode.workspace.getConfiguration;
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    ...getConfiguration(),
    get: (key: string) => (key === "types.autoCheck" ? true : getConfiguration().get(key)),
  }));
}

test("Start uses the same saved app entry as discovery after a federation rename", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-renamed-launch-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { dev: "rsbuild dev", local: "rsbuild dev --config local.ts" } }),
  );
  fs.writeFileSync(path.join(root, "local.ts"), 'export default { name: "renamed" };');
  Object.assign(vscode.workspace, {
    workspaceFolders: [{ name: "sample", uri: vscode.Uri.file(root) }],
  });
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    inspect: () => ({
      workspaceValue: { retired: { path: ".", scripts: { start: "local" } } },
    }),
    get: () => undefined,
  }));
  const sendText = t.mock.fn();
  const createTerminal = t.mock.method(vscode.window, "createTerminal", () => ({
    show() {},
    sendText,
  }));
  const provider = new MfDashboardProvider(() => terms);
  t.after(() => {
    provider.dispose();
    Reflect.deleteProperty(vscode.workspace, "workspaceFolders");
    fs.rmSync(root, { recursive: true, force: true });
  });

  await provider.refresh();
  const [row] = provider.session.nodes();
  assert.equal(row?.name, "renamed");
  await provider.start(row);
  assert.equal(createTerminal.mock.callCount(), 1);
  assert.deepEqual(createTerminal.mock.calls[0].arguments[0], {
    name: "MF renamed",
    cwd: root,
  });
  assert.deepEqual(sendText.mock.calls[0].arguments, ["npm run local"]);
});

test("saving the selected profile or start script refreshes the next rebuild's environment", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-profile-save-"));
  const pkg = path.join(root, "package.json");
  const profile = path.join(root, ".env.review.local");
  fs.writeFileSync(pkg, '{"scripts":{"dev":"rsbuild dev --env-mode review"}}');
  fs.writeFileSync(profile, "FIXTURE_VARIANT=initial\n");
  fs.writeFileSync(
    path.join(root, "rsbuild.config.ts"),
    'export default { plugins: [pluginModuleFederation({ name: "fixture", dts: { generateTypes: true, consumeTypes: false } })] };',
  );
  Object.assign(vscode.workspace, {
    workspaceFolders: [{ name: "sample", uri: vscode.Uri.file(root) }],
  });
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    async update() {},
    inspect: () => ({ workspaceValue: { fixture: { path: "." } } }),
    get: () => undefined,
  }));
  const provider = new MfDashboardProvider(() => terms);
  t.after(() => {
    provider.dispose();
    Reflect.deleteProperty(vscode.workspace, "workspaceFolders");
    fs.rmSync(root, { recursive: true, force: true });
  });

  await provider.refresh();
  const environment = () => provider.session.loaded[0]?.launchEnvironment;
  assert.deepEqual(environment(), { envMode: "review", env: { FIXTURE_VARIANT: "initial" } });

  fs.writeFileSync(profile, "FIXTURE_VARIANT=updated-profile\n");
  await provider.fileSaved(profile);
  assert.equal(environment()?.env.FIXTURE_VARIANT, "updated-profile");

  fs.writeFileSync(
    pkg,
    '{"scripts":{"dev":"cross-env FIXTURE_VARIANT=script rsbuild dev --env-mode review"}}',
  );
  await provider.fileSaved(pkg);
  assert.equal(environment()?.env.FIXTURE_VARIANT, "script");
});

test("saving a nested launch config or its JSON import refreshes the first discovery snapshot", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-config-save-"));
  const tools = path.join(root, "tools");
  const config = path.join(tools, "launch.ts");
  const data = path.join(tools, "listener.json");
  const options = path.join(tools, "federation.ts");
  fs.mkdirSync(tools);
  fs.writeFileSync(
    path.join(root, "package.json"),
    '{"scripts":{"dev":"rsbuild dev -c tools/launch.ts"}}',
  );
  fs.writeFileSync(data, '{"port":4675}');
  fs.writeFileSync(options, 'export const options = { name: "fixture", dts: false };');
  const source = `import { options } from './federation';
    import listener from './listener.json' with { type: 'json' };
    export default { server: { port: listener.port }, plugins: [pluginModuleFederation(options)] };`;
  fs.writeFileSync(config, source);
  Object.assign(vscode.workspace, {
    workspaceFolders: [{ name: "sample", uri: vscode.Uri.file(root) }],
  });
  let apps: unknown;
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    async update(_key: string, value: unknown) {
      apps = value;
    },
    inspect: () => ({ workspaceValue: apps }),
    get: () => undefined,
  }));
  const provider = new MfDashboardProvider(() => terms);
  t.after(() => {
    provider.dispose();
    Reflect.deleteProperty(vscode.workspace, "workspaceFolders");
    fs.rmSync(root, { recursive: true, force: true });
  });

  await provider.discover();
  const loaded = () => provider.session.loaded[0];
  assert.equal(loaded()?.configFile, options);
  assert.equal(loaded()?.port, 4675);
  fs.writeFileSync(data, '{"port": 4676}\n');
  await provider.fileSaved(data);
  assert.equal(loaded()?.port, 4676);

  fs.writeFileSync(config, source.replace("port: listener.port", "port: listener.port + 1"));
  await provider.fileSaved(config);
  assert.equal(loaded()?.port, 4677);
});

test("Fetch and Rebuild reveal installed types without a filesystem event", async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mf-watch-refresh-")));
  const consumer = path.join(root, "workshop");
  const producer = path.join(root, "palette");
  const destination = path.join(consumer, "@mf-types", "paint");
  const sdk = path.join(consumer, "node_modules", "adm-zip");
  for (const folder of [consumer, producer, destination, sdk])
    fs.mkdirSync(folder, { recursive: true });
  let text = "export type Pigment = 'blue';";
  let online = true;
  let consumerOnline = true;
  let probeIntervalMs = 5000;
  let zipAgeMs = 60_000;
  let includeAnnex = false;
  const rebuildCommand = `${shellQuote(process.execPath)} --version`;
  let downloads = 0;
  fs.writeFileSync(path.join(consumer, "package.json"), "{}");
  fs.writeFileSync(
    path.join(consumer, "rsbuild.config.ts"),
    `export default defineConfig({server:{port:4400},plugins:[pluginModuleFederation({name:'workshop',dts:true,remotes:{paint:'palette@http://localhost:4401/mf-manifest.json'}})]});`,
  );
  fs.writeFileSync(
    path.join(consumer, "annex.config.ts"),
    fs
      .readFileSync(path.join(consumer, "rsbuild.config.ts"), "utf8")
      .replace("name:'workshop'", "name:'annex'"),
  );
  fs.writeFileSync(
    path.join(producer, "rsbuild.config.ts"),
    `export default defineConfig({server:{port:4401},plugins:[pluginModuleFederation({name:'palette',dts:true,manifest:true})]});`,
  );
  fs.writeFileSync(path.join(destination, "index.d.ts"), text);
  fs.writeFileSync(
    path.join(sdk, "index.js"),
    `const fs=require('node:fs'),path=require('node:path');
    module.exports=class {
      constructor(blob){
        const offset=30+blob.readUInt16LE(26)+blob.readUInt16LE(28);
        this.text=blob.subarray(offset,offset+blob.readUInt32LE(18));
      }
      getEntries(){return [{entryName:"index.d.ts",isDirectory:false}];}
      extractAllTo(folder){fs.writeFileSync(path.join(folder,"index.d.ts"),this.text);}
    };`,
  );
  Object.assign(vscode.workspace, {
    workspaceFolders: [{ name: "sample", uri: vscode.Uri.file(root) }],
  });
  t.after(() => {
    Reflect.deleteProperty(vscode.workspace, "workspaceFolders");
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(vscode.workspace, "getConfiguration", () => ({
    async update() {},
    inspect: () => ({
      workspaceValue: {
        workshop: { path: "workshop" },
        palette: { path: "palette" },
        ...(includeAnnex && { annex: { path: "workshop", configFile: "annex.config.ts" } }),
      },
    }),
    get: <T>(key: string): T | undefined =>
      (key === "structure"
        ? "tree"
        : key === "probeIntervalMs"
          ? probeIntervalMs
          : key === "commands.rebuildTypes"
            ? rebuildCommand
            : undefined) as T | undefined,
  }));
  t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
    const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
    const consumer = "port" in options && options.port === 4400;
    queueMicrotask(() =>
      socket.emit(
        online && (!consumer || consumerOnline) ? "connect" : "error",
        new Error("offline"),
      ),
    );
    return socket as unknown as net.Socket;
  });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    if (!online) throw new Error("offline");
    if (String(input).endsWith(".json"))
      return Response.json({
        metaData: { publicPath: "http://localhost:4401/", types: { zip: "types.zip" } },
      });
    downloads++;
    const bytes = zipFixture([{ file: "index.d.ts", text }]);
    return new Response(bytes, {
      headers: { "last-modified": new Date(Date.now() + zipAgeMs).toUTCString() },
    });
  });
  const store = createConfirmationStore();
  const link = { consumer: "workshop", alias: "paint", remoteName: "palette" };
  const persisted: (boolean | undefined)[] = [];
  let persistFails = false;
  const provider = new MfDashboardProvider(
    () => terms,
    store,
    () => {
      if (persistFails && fs.existsSync(path.join(destination, "index.d.ts")))
        throw new Error("fixture storage unavailable");
      persisted.push(store.install(link)?.fromManifest);
    },
  );
  t.after(() => provider.dispose());
  await provider.refresh();
  const workshop = () => provider.getChildren().find((node) => node.name === "workshop")!;
  const row = () => workshop().children[0];
  const initial = store.install(link);
  assert.ok(initial);
  assert.equal(
    provider.session.typesForLink({ ...link, url: "http://localhost:4401/mf-manifest.json" }),
    "ok",
  );
  assert.equal(persisted.length, 1);
  await provider.refresh();
  assert.equal(downloads, 3, "one initial probe, one comparison, then only the next probe");
  text = "export type Pigment = 'violet';";
  fs.writeFileSync(path.join(destination, "index.d.ts"), text);
  await provider.refresh();
  assert.equal(persisted.length, 2);
  assert.notEqual(store.install(link)?.zipHash, initial.zipHash);
  assert.equal(row().kind, "listen");
  online = false;
  fs.writeFileSync(
    path.join(destination, "index.d.ts"),
    "export type Pigment = 'changed offline';",
  );
  await provider.refresh();
  assert.equal(row().kind, "silent");
  assert.doesNotMatch(row().description, /@mf-types/);
  assert.ok(row().tooltip.includes(terms.typesChanged));
  assert.equal(persisted.length, 2);

  online = true;
  consumerOnline = false;
  await provider.refresh("timer");
  const linkId = row().linkId;
  assert.ok(linkId);
  assert.equal(provider.refetch(linkId), true);
  const beforeFetch = persisted.length;
  await provider.finishRefetch(linkId).finally(() => provider.releaseRefetch(linkId));
  assert.equal(fs.readFileSync(path.join(destination, "index.d.ts"), "utf8"), text);
  assert.equal(persisted[beforeFetch], true, "Fetch saves the proof before refreshing the tree");

  probeIntervalMs = 0;
  fs.rmSync(path.dirname(destination), { recursive: true });
  await provider.refresh();
  assert.equal(provider.typeDetails(linkId)?.archiveMatch, "missing");
  assert.match(row().contextValue, /^unfetched\b/);
  assert.ok(!workshop().contextValue.split(" ").includes("types"));
  assert.ok(!row().contextValue.split(" ").includes("types"));
  const requests = t.mock.method(provider.session["ports"], "probe");
  text = "export type Pigment = 'amber';";
  assert.equal(provider.refetch(linkId), true);
  await provider.finishRefetch(linkId).finally(() => provider.releaseRefetch(linkId));
  assert.equal(fs.readFileSync(path.join(destination, "index.d.ts"), "utf8"), text);
  assert.equal(provider.typeDetails(linkId)?.archiveMatch, "matches");
  assert.doesNotMatch(row().contextValue, /^unfetched\b/);
  assert.ok(workshop().contextValue.split(" ").includes("types"));
  assert.ok(row().contextValue.split(" ").includes("types"));
  assert.equal(requests.mock.callCount(), 0);

  fs.rmSync(path.dirname(destination), { recursive: true });
  await provider.refresh();
  persistFails = true;
  assert.equal(provider.refetch(linkId), true);
  await provider.finishRefetch(linkId).finally(() => provider.releaseRefetch(linkId));
  assert.equal(provider.session.refetchErrors.has(linkId), true);
  assert.equal(fs.readFileSync(path.join(destination, "index.d.ts"), "utf8"), text);
  assert.ok(workshop().contextValue.split(" ").includes("types"));
  assert.ok(row().contextValue.split(" ").includes("types"));

  persistFails = false;
  includeAnnex = true;
  zipAgeMs = -60_000;
  fs.writeFileSync(path.join(consumer, "index.ts"), "export const item = true;");
  fs.rmSync(path.dirname(destination), { recursive: true });
  await provider.refresh();
  requests.mock.resetCalls();
  assert.ok(!workshop().contextValue.split(" ").includes("types"));
  assert.ok(!row().contextValue.split(" ").includes("types"));
  const annex = () => provider.getChildren().find((node) => node.name === "annex")!;
  assert.ok(!annex().contextValue.split(" ").includes("types"));
  assert.ok(!annex().children[0]?.contextValue.split(" ").includes("types"));
  await provider.rebuild(workshop());
  assert.ok(store.generation("workshop"));
  assert.equal(fs.readFileSync(path.join(destination, "index.d.ts"), "utf8"), text);
  assert.ok(workshop().contextValue.split(" ").includes("types"));
  assert.ok(row().contextValue.split(" ").includes("types"));
  assert.ok(annex().contextValue.split(" ").includes("types"));
  assert.ok(annex().children[0]?.contextValue.split(" ").includes("types"));
  assert.equal(requests.mock.callCount(), 0);

  fs.rmSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(path.join(consumer, "index.ts"), "export const item = 'changed';");
  await provider.refresh();
  persistFails = true;
  await provider.rebuild(workshop());
  assert.match(provider.session.rebuildErrors.get("workshop") ?? "", /fixture storage unavailable/);
  assert.equal(fs.readFileSync(path.join(destination, "index.d.ts"), "utf8"), text);
  assert.ok(workshop().contextValue.split(" ").includes("types"));
  assert.ok(row().contextValue.split(" ").includes("types"));
});

test("stat failures in installed types do not prevent rendering the dashboard", (t) => {
  enableAutomaticTypeChecks(t);
  const producer = localApp("producer", "/producer", { generateTypes: false });
  const consumer = localApp("consumer", "/consumer", {
    consumeTypes: true,
    remotes: [{ alias: "producer", name: "producer", url: null }],
  });
  const provider = new MfDashboardProvider(() => terms);
  t.after(() => provider.dispose());
  provider.session.loaded = [consumer, producer, localApp("other", "/other")];
  for (const code of ["EACCES", "EIO", "ENOTDIR"]) {
    const stat = t.mock.method(fs, "statSync", () => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      provider.session.beforeRefreshChange();
      const rows = provider.getChildren();
      assert.deepEqual(
        rows.map((row) => row.name),
        ["consumer", "other"],
      );
      assert.equal(rows[0].children[0].name, "producer");
      assert.equal(
        provider.session.typesForLink({
          consumer: "consumer",
          alias: "producer",
          remoteName: "producer",
          url: null,
        }),
        "manual",
      );
    } finally {
      stat.mock.restore();
    }
  }
});

test("shared producers are scanned once and invalidated with the link status cache", async (t) => {
  enableAutomaticTypeChecks(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mf-producer-cache-")));
  const producer = localApp("producer", root);
  const source = path.join(root, "app.ts");
  fs.writeFileSync(source, "export const app = 1;");
  const evidenceEvents: string[] = [];
  const provider = new MfDashboardProvider(
    () => terms,
    undefined,
    undefined,
    createLogger({
      enabled: () => true,
      write: (_level, text) => evidenceEvents.push(text),
    }),
  );
  t.after(() => {
    provider.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  provider.session.loaded = [
    producer,
    ...["a", "b"].map((name) =>
      localApp(name, `/${name}`, {
        consumeTypes: true,
        remotes: [
          { alias: "producer", name: "producer", url: "http://localhost:4100/mf-manifest.json" },
        ],
      }),
    ),
  ];
  const linkA = {
    consumer: "a",
    alias: "producer",
    remoteName: "producer",
    url: "http://localhost:4100/mf-manifest.json",
  };
  const linkB = { ...linkA, consumer: "b" };
  const read = t.mock.method(fs, "readFileSync");
  const count = () => read.mock.calls.filter((call) => String(call.arguments[0]) === source).length;
  provider.session.typesForLink(linkA);
  provider.session.typesForLink(linkB);
  assert.equal(count(), 1);
  provider.session.typesForLink(linkA);
  assert.equal(count(), 1);
  fs.writeFileSync(source, "export const app = 2;");
  provider.session.beforeRefreshChange();
  provider.session.typesForLink(linkB);
  provider.session.typesForLink(linkA);
  assert.equal(count(), 2);
  provider.session.onRefreshFailed();
  provider.session.typesForLink(linkA);
  assert.equal(count(), 2);
  fs.writeFileSync(source, "export const app = 3;");
  await provider.fileSaved(source);
  // fileSaved's notification observes both links; they share the new producer snapshot.
  provider.session.typesForLink(linkA);
  provider.session.typesForLink(linkB);
  assert.equal(count(), 2, "source saves keep byte reads off the extension host");
  const sourceScans = () =>
    evidenceEvents.filter((text) => text.includes("fingerprint.sources.") && text.includes(root))
      .length;
  const beforeSettle = sourceScans();
  t.mock.timers.tick(15_000);
  await provider["run"](async () => {});
  provider.session.typesForLink(linkA);
  provider.session.typesForLink(linkB);
  assert.equal(
    sourceScans(),
    beforeSettle + 1,
    "the settle timer refreshes the shared producer once",
  );
  assert.equal(count(), 2, "the settle check keeps source reads in the worker");
});

test("manifest documents update in place and keep credentials out of their URI", () => {
  const documents = new ManifestDocuments();
  const events: string[] = [];
  const listener = documents.onDidChange((uri) => events.push(uri.toString()));
  try {
    const url = "https://user:password@example.com/mf-manifest.json?token=secret";
    const first = documents.uri("widget", url, "old");
    const second = documents.uri("widget", url, "new");
    assert.equal(first.toString(), second.toString());
    assert.equal(documents.provideTextDocumentContent(first), "new");
    assert.equal(first.path, "/widget.json");
    assert.match(first.query, /^[a-f0-9]{64}$/);
    for (const secret of ["user", "password", "example.com", "token", "secret"]) {
      assert.equal(first.toString().includes(secret), false);
    }
    const other = documents.uri("widget", `${url}&other=1`, "other");
    assert.notEqual(other.toString(), first.toString());
    assert.equal(documents.provideTextDocumentContent(first), "new");
    assert.equal(documents.provideTextDocumentContent(other), "other");
    assert.deepEqual(events, [first.toString(), second.toString(), other.toString()]);
    documents.dispose();
    assert.equal(documents.provideTextDocumentContent(first), "");
  } finally {
    listener.dispose();
    documents.dispose();
  }
});

test("manifest command rejects unconfigured extra URLs and separates fetch and editor failures", async (t) => {
  const provider = new MfDashboardProvider(() => terms);
  const url = "https://configured.example/mf-manifest.json";
  const errors: string[] = [];
  const requests: string[] = [];
  t.mock.method(vscode.window, "showErrorMessage", (message: string) => errors.push(message));
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    requests.push(String(input));
    return new Response('{"name":"widget"}', { headers: { "content-type": "application/json" } });
  });
  const show = t.mock.method(vscode.window, "showTextDocument", async () => {});
  try {
    provider.session.extraUrls = [url];
    const extra = provider.session.nodes()[0];
    await provider.openManifest({ ...extra, id: "extra:https://unconfigured.example/secret" });
    await provider.openManifest(undefined);
    assert.deepEqual(requests, []);
    await provider.openManifest(extra);
    assert.deepEqual(requests, [url]);
    assert.equal(show.mock.callCount(), 1);
    assert.deepEqual(errors, []);

    show.mock.mockImplementation(async () => {
      throw new Error("editor failed");
    });
    await provider.openManifest(extra);
    assert.equal(errors.pop(), "MF dashboard: could not open manifest preview");

    fetchMock.mock.mockImplementation(async () => new Response("missing", { status: 404 }));
    await provider.openManifest(extra);
    assert.equal(errors.pop(), "MF dashboard: manifest is not reachable (HTTP 404)");
    fetchMock.mock.mockImplementation(async () => {
      throw new Error("timeout");
    });
    await provider.openManifest(extra);
    assert.equal(errors.pop(), "MF dashboard: manifest request timed out");
    fetchMock.mock.mockImplementation(async () => {
      throw new Error("ECONNREFUSED");
    });
    await provider.openManifest(extra);
    assert.equal(errors.pop(), "MF dashboard: manifest network error");
    assert.equal(show.mock.callCount(), 2);

    provider.session.extraUrls = [];
    const count = fetchMock.mock.callCount();
    await provider.openManifest(extra);
    assert.equal(fetchMock.mock.callCount(), count);
  } finally {
    provider.dispose();
  }
});

test("unchanged status and unreadable-type warnings stay quiet until recovery", (t) => {
  enableAutomaticTypeChecks(t);
  const events: { level: string; text: string }[] = [];
  const log = createLogger({
    enabled: () => true,
    write: (level, text) => events.push({ level, text }),
  });
  const provider = new MfDashboardProvider(() => terms, undefined, undefined, log);
  t.after(() => provider.dispose());
  provider.session.loaded = [
    localApp("consumer", "/consumer", {
      consumeTypes: true,
      remotes: [{ alias: "remote", name: "remote", url: null }],
    }),
    localApp("remote", "/remote", { generateTypes: false }),
  ];
  let broken = true;
  const original = fs.statSync;
  t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
    if (broken && String(args[0]).includes("@mf-types"))
      throw Object.assign(new Error("SECRET"), { code: "EACCES" });
    return Reflect.apply(original, fs, args);
  });
  const render = () => {
    provider.session.beforeRefreshChange();
    provider.session.relabel(terms);
  };
  render();
  render();
  assert.equal(events.filter((event) => event.level === "warn").length, 1);
  assert.equal(events.filter((event) => event.text.startsWith("status.changed")).length, 2);
  broken = false;
  render();
  broken = true;
  render();
  assert.equal(events.filter((event) => event.level === "warn").length, 2);
  assert.equal(
    events.some((event) => event.text.includes("SECRET")),
    false,
  );
});

test("a malformed producer tsconfig leaves the rest of the tree visible with unknown type evidence", (t) => {
  enableAutomaticTypeChecks(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-bad-tsconfig-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "tsconfig.json"), '{"include":broken}');
  const provider = new MfDashboardProvider(() => terms);
  t.after(() => provider.dispose());
  provider.session.loaded = [
    localApp("consumer", root, {
      consumeTypes: true,
      remotes: [{ alias: "producer", name: "producer", url: null }],
    }),
    localApp("producer", root),
    localApp("other", root),
  ];
  const rows = provider.getChildren();
  assert.deepEqual(
    rows.map((row) => row.name),
    ["consumer", "other"],
  );
  assert.equal(rows[0].children[0].name, "producer");
  assert.deepEqual(provider.typeDetails(rows[0].children[0].linkId!), {
    status: "unknown",
    archiveMatch: "missing",
    sourceFreshness: "unknown",
  });
  assert.equal(
    provider.session.typesForLink({
      consumer: "consumer",
      alias: "producer",
      remoteName: "producer",
      url: null,
    }),
    "unknown",
  );
});
