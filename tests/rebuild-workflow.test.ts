import { createLogger } from "../src/shared/lib/logging.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appProbeId,
  createProbeBook,
  putAppResult,
  type LocalApp,
} from "../src/entities/microfrontend/index.ts";
import { createConfirmationStore } from "../src/entities/federated-types/index.ts";
import {
  collectProducerEvidence,
  dependencyEvidence,
} from "../src/features/rebuild-types/lib/evidence.ts";
import { rebuildTypes } from "../src/features/rebuild-types/lib/workflow.ts";
import type { RebuildContext } from "../src/features/rebuild-types/models/workflow.ts";
import { installRemoteTypes } from "../src/features/refetch-types/lib/remote.ts";
import { loadKnownApps } from "../src/widgets/mf-dashboard-tree/lib/known-apps.ts";
import { localApp } from "./support/app.ts";
import { noLog } from "../src/shared/config/logging.ts";
import { runRebuildCommand } from "../src/features/rebuild-types/lib/command.ts";
import { LocatedError } from "../src/shared/models/source-problem.ts";

test("a custom build keeps stdout progress separate from TypeScript errors in stderr", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-compiler-output-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "value.ts");
  fs.writeFileSync(source, '\nexport const value: number = "text";\n');
  const runner = path.join(root, "compile.cjs");
  fs.writeFileSync(
    runner,
    `
const { spawnSync } = require('node:child_process');
process.stdout.write('running compiler ... ');
const result = spawnSync(process.execPath, [${JSON.stringify(path.resolve("node_modules/typescript/bin/tsc"))}, '--pretty', 'false', '--noEmit', 'value.ts']);
process.stderr.write(result.stdout);
process.exitCode = result.status;
`,
  );
  await assert.rejects(
    runRebuildCommand(localApp("app", root), `"${process.execPath}" compile.cjs`, noLog),
    (error: unknown) =>
      error instanceof LocatedError &&
      error.problems.some(
        ({ file, line, code }) => file === source && line === 2 && code === "TS2322",
      ),
  );
});

test("a dependency named __proto__ retains its published ZIP hash", () => {
  const child = localApp("__proto__", path.resolve("child"), { generateTypes: true });
  const parent = localApp("parent", path.resolve("parent"), {
    remotes: [{ alias: "child", name: child.name, url: null }],
  });
  const evidence = dependencyEvidence(
    parent,
    [parent, child],
    createProbeBook(),
    new Map([[child.name, "hash"]]),
  );
  assert.deepEqual(evidence.dependencies, ["__proto__"]);
  assert.equal(Object.hasOwn(evidence.dependencyZipHashes, "__proto__"), true);
  assert.equal(evidence.dependencyZipHashes.__proto__, "hash");
  assert.equal(JSON.stringify(evidence.dependencyZipHashes), '{"__proto__":"hash"}');
});

for (const [generator, command, staged] of [
  ["the built-in", "", false],
  ["the staged", "", true],
  ["a custom", "build {name}", false],
] as const) {
  for (const changed of ["source", "config", "tsconfig"]) {
    test(`single rebuild rejects a moving ${changed} with ${generator} generator`, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-moving-rebuild-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const app = localApp("app", root);
      const source = path.join(root, "app.ts");
      const tsconfig = path.join(root, "tsconfig.json");
      fs.writeFileSync(source, "export const value = 1;");
      fs.writeFileSync(app.configFile, "export default {name:'app'};");
      fs.writeFileSync(tsconfig, '{"include":["app.ts"]}');
      const mutate = () => {
        if (changed === "tsconfig") {
          fs.writeFileSync(tsconfig, '{"include":["app.ts"],"compilerOptions":{"strict":true}}');
          return;
        }
        const file =
          changed === "source" ? source : changed === "config" ? app.configFile : tsconfig;
        fs.appendFileSync(file, "\n/* edited during generation */\n");
      };
      const confirmations = createConfirmationStore();
      const published = new Map<string, string>();
      let completed = 0;
      const context: RebuildContext = {
        apps: [app],
        book: createProbeBook(),
        confirmations,
        published,
        settings: {
          "mf-dashboard.scripts.start": "dev",
          rebuildCommand: command,
          envMode: "development",
        },
        refetchCommand: () => "",
        persist() {},
        rebuilt() {
          completed++;
        },
      };
      await assert.rejects(
        rebuildTypes(app.name, context, {
          collectProducerEvidence,
          async installRemoteTypes() {
            throw new Error("no dependencies");
          },
          async generateFederatedTypes(_input, _signal, beforePublish) {
            if (staged) await beforePublish?.();
            mutate();
            return { zipHash: "old-source-zip", zipPath: "unused", zipUrl: "unused" };
          },
          async runShell() {
            mutate();
            return 0;
          },
          async hashManifestZip() {
            return { zipHash: "old-source-zip", zipUrl: "unused" };
          },
        }),
        /changed during type generation/,
      );
      assert.equal(confirmations.generation(app.name), null);
      assert.equal(published.has(app.name), false);
      assert.equal(completed, 0);
    });
  }
}

test("single rebuild ignores an unrelated broken project and still rejects a broken dependency", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-scoped-rebuild-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const selected = localApp("selected", path.join(root, "selected"));
  const broken = localApp("broken", path.join(root, "broken"));
  for (const app of [selected, broken]) fs.mkdirSync(app.folder);
  fs.writeFileSync(path.join(selected.folder, "app.ts"), "export const value=1;");
  fs.writeFileSync(path.join(broken.folder, "tsconfig.json"), "{ invalid");
  let generated = 0;
  const context: RebuildContext = {
    apps: [selected, broken],
    book: createProbeBook(),
    confirmations: createConfirmationStore(),
    published: new Map(),
    settings: { "mf-dashboard.scripts.start": "dev", rebuildCommand: "", envMode: "development" },
    refetchCommand: () => "",
    persist() {},
    rebuilt() {},
  };
  const operations: NonNullable<Parameters<typeof rebuildTypes>[2]> = {
    collectProducerEvidence,
    async generateFederatedTypes() {
      generated++;
      return { zipHash: "zip", zipPath: "unused", zipUrl: "unused" };
    },
    async installRemoteTypes() {
      throw new Error("unexpected install");
    },
    async runShell() {
      throw new Error("unexpected shell");
    },
    async hashManifestZip() {
      throw new Error("unexpected hash");
    },
  };
  await rebuildTypes(selected.name, context, operations);
  assert.equal(generated, 1);
  selected.remotes = [{ name: broken.name, alias: "broken", url: null }];
  await assert.rejects(rebuildTypes(selected.name, context, operations));
  assert.equal(generated, 1);
});

for (const cancelDuring of ["planning", "verification"]) {
  test(`legacy rebuild can be cancelled during its ${cancelDuring} source scan`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-cancel-legacy-sources-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = localApp("widget", root);
    fs.writeFileSync(path.join(root, "index.ts"), "export type Widget = number;");
    const controller = new AbortController();
    let generated = false;
    const log = createLogger({
      enabled: () => true,
      write: (_level, line) => {
        if (
          line.includes("evidence.task.finished") &&
          generated === (cancelDuring === "verification")
        )
          controller.abort();
      },
    }).operation("rebuild");
    const confirmations = createConfirmationStore();
    await assert.rejects(
      rebuildTypes(
        app.name,
        {
          apps: [app],
          book: createProbeBook(),
          confirmations,
          published: new Map(),
          settings: {
            "mf-dashboard.scripts.start": "dev",
            rebuildCommand: "",
            envMode: "development",
          },
          refetchCommand: () => "",
          signal: controller.signal,
          log,
          persist: () => assert.fail("The interrupted build must not persist a generation"),
          rebuilt: () => assert.fail("The interrupted build must not be marked rebuilt"),
          onFinishing: () => assert.fail("The interrupted build must not finish successfully"),
        },
        {
          collectProducerEvidence,
          async generateFederatedTypes() {
            generated = true;
            return { zipHash: "new", zipPath: "unused", zipUrl: "unused" };
          },
          installRemoteTypes: async () => assert.fail("There are no dependencies to install"),
          runShell: async () => assert.fail("There is no custom build command"),
          hashManifestZip: async () => assert.fail("Generation supplies the hash"),
        },
      ),
      (error) => error === controller.signal.reason,
    );
    assert.equal(generated, cancelDuring === "verification");
    assert.equal(confirmations.generation(app.name), null);
  });
}

for (const failed of ["process termination", "saving", "both operations"]) {
  test(`legacy cancellation attempts to persist completed installs and reports failure in ${failed}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-legacy-cancel-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const remotes = ["catalog", "search"].map((name) => ({
      name,
      alias: name,
      url: `https://${name}.example/mf-manifest.json`,
    }));
    const app = localApp("storefront", root, { consumeTypes: true, remotes });
    fs.writeFileSync(path.join(root, "index.ts"), "export type View = string;");
    const confirmations = createConfirmationStore();
    const controller = new AbortController();
    const stopFailure = new Error("Could not stop refetch process tree");
    const saveFailure = new Error("Could not save install confirmations");
    const persisted: ReturnType<typeof confirmations.snapshot>[] = [];
    await assert.rejects(
      rebuildTypes(
        app.name,
        {
          apps: [app],
          book: createProbeBook(),
          confirmations,
          published: new Map(),
          settings: {
            "mf-dashboard.scripts.start": "dev",
            rebuildCommand: "",
            envMode: "development",
          },
          refetchCommand: () => "refetch",
          signal: controller.signal,
          persist() {
            persisted.push(confirmations.snapshot());
            if (failed !== "process termination") throw saveFailure;
          },
          rebuilt: () => assert.fail("The cancelled app cannot be marked rebuilt"),
        },
        {
          collectProducerEvidence,
          async installRemoteTypes(_app, remote) {
            if (remote.name === "search") {
              controller.abort();
              throw failed === "saving" ? controller.signal.reason : stopFailure;
            }
            return { filesFingerprint: "catalog-files", zipHash: "catalog-zip" };
          },
          generateFederatedTypes: async () => assert.fail("The cancelled app cannot generate"),
          runShell: async () => assert.fail("The command should be handled by the test refetch"),
          hashManifestZip: async () => assert.fail("The cancelled app cannot publish"),
        },
      ),
      (error) => error === (failed === "saving" ? saveFailure : stopFailure),
    );
    assert.equal(persisted.length, 1);
    assert.deepEqual(
      persisted[0].installs.map(({ zipHash }) => zipHash),
      ["catalog-zip"],
    );
  });
}

test("rebuild installs dependencies before generation and saves the newly built dependency hash", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-rebuild-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = localApp("child", path.join(root, "child"));
  const parent = localApp("parent", path.join(root, "parent"), {
    launchEnvironment: { envMode: "fixture.profile", env: { FIXTURE_VARIANT: "local" } },
    consumeTypes: true,
    remotes: [
      { alias: "child", name: "child", url: "https://configured.example/mf-manifest.json" },
    ],
  });
  for (const app of [parent, child]) {
    fs.mkdirSync(app.folder);
    fs.writeFileSync(path.join(app.folder, "app.ts"), app.name);
  }
  const events: string[] = [];
  const confirmations = createConfirmationStore();
  const book = createProbeBook();
  putAppResult(book, "child", {
    portOpen: true,
    manifestReachable: true,
    buildVersion: null,
    zipUrl: "https://example.com/types.zip",
    zipMtime: null,
    zipHash: "old",
    exposes: [],
    shared: [],
  });
  const logMessages: string[] = [];
  const log = createLogger({
    enabled: () => true,
    write: (_level, text) => logMessages.push(text),
  }).operation("rebuild");
  const context: RebuildContext = {
    log,
    apps: [parent, child],
    book,
    confirmations,
    published: new Map(),
    settings: { "mf-dashboard.scripts.start": "dev", rebuildCommand: "", envMode: "development" },
    refetchCommand: () => "",
    persist: () => {
      events.push("persist");
    },
    rebuilt: (name) => {
      events.push(`done:${name}`);
    },
  };
  const operations: NonNullable<Parameters<typeof rebuildTypes>[2]> = {
    collectProducerEvidence,
    async installRemoteTypes(app, remote, url) {
      events.push(`install:${app.name}:${remote.name}`);
      assert.equal(url, "http://127.0.0.1:4100/mf-manifest.json");
      return { filesFingerprint: "installed", zipHash: "new-child" };
    },
    async generateFederatedTypes(input) {
      const name = path.basename(input.appDir);
      assert.equal(input.name, name);
      const launch = name === parent.name ? parent.launchEnvironment : undefined;
      assert.equal(input.envMode, launch?.envMode ?? "development");
      assert.deepEqual(input.env, launch?.env);
      events.push(`generate:${name}`);
      return { zipPath: "unused", zipUrl: "unused", zipHash: `new-${name}` };
    },
    async hashManifestZip() {
      throw new Error("no custom command");
    },
    async runShell() {
      throw new Error("no custom command");
    },
  };
  await rebuildTypes("parent", context, operations);
  assert.deepEqual(events, [
    "generate:child",
    "persist",
    "done:child",
    "install:parent:child",
    "persist",
    "generate:parent",
    "persist",
    "done:parent",
  ]);
  assert.deepEqual(confirmations.generation("parent")?.builtDependencyHashes, {
    child: "new-child",
  });
  const installed = confirmations.install({
    consumer: "parent",
    alias: "child",
    remoteName: "child",
  });
  assert.ok(installed);
  assert.equal(installed.url, parent.remotes[0].url);
  assert.equal(installed.fromManifest, false);

  // The probe still has the old hash, but Last-Modified lets the child skip the next rebuild.
  const childProbe = book.apps.get(appProbeId("child"));
  assert.ok(childProbe);
  childProbe.zipMtime = Date.now() + 60_000;
  fs.writeFileSync(path.join(parent.folder, "app.ts"), "parent changed");
  events.length = 0;
  await rebuildTypes("parent", context, operations);
  assert.deepEqual(events, [
    "install:parent:child",
    "persist",
    "generate:parent",
    "persist",
    "done:parent",
  ]);
  assert.equal(childProbe.zipHash, "old", "the probe has not caught up with generation");
  assert.deepEqual(confirmations.generation("parent")?.builtDependencyHashes, {
    child: "new-child",
  });

  for (const app of [parent, child]) {
    putAppResult(book, app.name, {
      portOpen: true,
      manifestReachable: true,
      buildVersion: null,
      zipUrl: "https://example.com/types.zip",
      zipMtime: null,
      zipHash: `new-${app.name}`,
      exposes: [],
      shared: [],
    });
  }
  events.length = 0;
  await rebuildTypes("parent", context, operations);
  assert.equal(events.length, 0, "unchanged confirmed generations should be skipped");
  assert.ok(
    logMessages.some(
      (text) =>
        text.includes("action=skip") && text.includes("reason=sources-and-dependencies-fresh"),
    ),
  );
  assert.ok(
    logMessages.some((text) => text.includes("types.rebuild.plan") && text.includes("operation=1")),
  );
  book.apps.clear();

  events.length = 0;
  await assert.rejects(
    () =>
      rebuildTypes("parent", context, {
        ...operations,
        async installRemoteTypes() {
          events.push("failed-install");
          throw new Error("installation failed");
        },
      }),
    /installation failed/,
  );
  assert.deepEqual(events, ["generate:child", "persist", "done:child", "failed-install"]);

  child.remotes = [{ alias: "parent", name: "parent", url: null }];
  events.length = 0;
  await assert.rejects(() => rebuildTypes("parent", context, operations), /cycle:/);
  assert.deepEqual(events, []);
});

test("custom rebuild checks the published archive and never confirms a failed command", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-rebuild-command-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "rsbuild.config.ts"),
    `export default { name: 'app', server: { port: 4100 }, dts: { generateTypes: true, consumeTypes: false } };`,
  );
  const apps = {
    retired: { path: ".", manifestPath: "custom.json" },
    app: { path: "missing", manifestPath: "unrelated.json" },
  };
  const confirmations = createConfirmationStore();
  const messages: string[] = [];
  const log = createLogger({
    enabled: (level) => ["info", "warn", "error"].includes(level),
    write: (_level, text) => messages.push(text),
  }).operation("rebuild");
  const context: RebuildContext = {
    log,
    apps: loadKnownApps([{ name: "sample", path: root }], apps, "development"),
    book: createProbeBook(),
    confirmations,
    published: new Map(),
    settings: {
      "mf-dashboard.scripts.start": "dev",
      "mf-dashboard.apps": apps,
      rebuildCommand: "build {name}",
      envMode: "development",
    },
    refetchCommand: () => "",
    persist() {},
    rebuilt() {},
  };
  let checked = 0;
  const operations: NonNullable<Parameters<typeof rebuildTypes>[2]> = {
    collectProducerEvidence,
    async installRemoteTypes() {
      throw new Error("consumption disabled");
    },
    async generateFederatedTypes() {
      throw new Error("custom command selected");
    },
    async runShell(command, cwd, timeout) {
      assert.equal(command, "build 'app'");
      assert.equal(cwd, root);
      assert.equal(timeout, 300000);
      return 0;
    },
    async hashManifestZip(input) {
      checked++;
      assert.equal(input.manifestUrl, "http://127.0.0.1:4100/custom.json");
      return { zipUrl: "unused", zipHash: "published" };
    },
  };
  await rebuildTypes("app", context, operations);
  assert.equal(confirmations.generation("app")?.zipHash, "published");
  assert.equal(context.published.get("app"), "published");
  assert.equal(checked, 1);
  await assert.rejects(
    () =>
      rebuildTypes("app", context, {
        ...operations,
        async runShell() {
          return 3;
        },
      }),
    /rebuild command exited 3/,
  );
  assert.equal(checked, 1);
  assert.equal(confirmations.generation("app")?.zipHash, "published");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /shell.failed operation=1 source=rebuild/);
  assert.match(messages[0], /kind=rebuild reason=shell-exit exitCode=3/);
  assert.equal(messages[0].includes("build 'app'"), false);

  const saved = confirmations.generation("app")!;
  const local = {
    zipPath: path.join(root, "dist", "@mf-types.zip"),
    inputsFingerprint: "previous-compiler-inputs",
    apiHash: "previous-api",
    dependencyTypes: {},
  };
  confirmations.saveGeneration("app", saved.sourceFingerprint, saved.zipHash, {}, local, 123);
  await rebuildTypes("app", context, operations);
  assert.deepEqual(confirmations.generation("app")?.local, local);
  assert.equal(confirmations.generation("app")?.builtAt, 123);
  await rebuildTypes("app", context, {
    ...operations,
    async hashManifestZip() {
      return { zipUrl: "unused", zipHash: "different-zip" };
    },
  });
  assert.equal(confirmations.generation("app")?.zipHash, "different-zip");
  assert.equal(confirmations.generation("app")?.local, undefined);
});

test("failed fetch commands expose the exit code at Info without logging the command or error message", async () => {
  const messages: string[] = [];
  const log = createLogger({
    enabled: (level) => ["info", "warn", "error"].includes(level),
    write: (_level, text) => messages.push(text),
  }).operation("fetch");
  await assert.rejects(
    () =>
      installRemoteTypes(
        localApp("shell", "/shell"),
        { alias: "widget", name: "widget", url: "https://example.com/manifest.json" },
        "https://example.com/manifest.json",
        "fetch SECRET {typesFolder}",
        {
          async manifestZipUrl() {
            return "https://example.com/types.zip";
          },
          async refetchInstalled(input) {
            assert.ok(input.runCommand);
            const code = await input.runCommand(input.command, input.consumerFolder, 1000);
            throw new Error(`refetch command exited ${code}: SECRET`);
          },
          async runShell() {
            return 9;
          },
        },
        log,
      ),
    /refetch command exited 9/,
  );
  assert.ok(messages.some((text) => /kind=fetch reason=shell-exit exitCode=9/.test(text)));
  assert.ok(messages.every((text) => text.includes("operation=1 source=fetch")));
  assert.equal(messages.join(" ").includes("SECRET"), false);
});

test("remote installation shares safe template parameters and reports manifest failures", async () => {
  const consumer: LocalApp = localApp("shell", "/shell");
  const remote = { alias: "widget", name: "producer", url: "https://example.com/mf-manifest.json" };
  let installs = 0;
  const operations: NonNullable<Parameters<typeof installRemoteTypes>[4]> = {
    async manifestZipUrl(input) {
      assert.equal(input.manifestUrl, remote.url);
      return "https://example.com/types.zip";
    },
    async refetchInstalled(input) {
      installs++;
      assert.equal(input.command, "fetch '/shell/@mf-types/widget'");
      assert.equal(input.url, "https://example.com/types.zip");
      assert.equal(input.remoteAlias, "widget");
      return { filesFingerprint: "files", zipHash: "zip" };
    },
    async runShell() {
      return 0;
    },
  };
  assert.deepEqual(
    await installRemoteTypes(consumer, remote, remote.url, "fetch {typesFolder}", operations),
    { filesFingerprint: "files", zipHash: "zip" },
  );
  await assert.rejects(
    () =>
      installRemoteTypes(consumer, remote, remote.url, "", {
        ...operations,
        async manifestZipUrl() {
          throw new Error("network");
        },
      }),
    /unreachable dependency: producer/,
  );
  await assert.rejects(
    () =>
      installRemoteTypes(consumer, { ...remote, alias: "../escape" }, remote.url, "", operations),
    /unsafe remote alias/,
  );
  assert.equal(installs, 1);
});

test("a dependency without a URL or producer port fails before installation or generation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-unreachable-dependency-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = localApp("shell", root, {
    consumeTypes: true,
    remotes: [{ alias: "widget", name: "widget", url: null }],
  });
  const producer = localApp("widget", root, { port: null, generateTypes: false });
  const unexpected = t.mock.fn(() => {
    throw new Error("unexpected side effect");
  });
  const confirmations = createConfirmationStore();
  for (const apps of [[app], [app, producer]]) {
    await assert.rejects(
      () =>
        rebuildTypes(
          "shell",
          {
            apps,
            book: createProbeBook(),
            confirmations,
            published: new Map(),
            settings: {
              "mf-dashboard.scripts.start": "dev",
              rebuildCommand: "",
              envMode: "development",
            },
            refetchCommand: unexpected,
            persist: unexpected,
            rebuilt: unexpected,
          },
          {
            collectProducerEvidence,
            installRemoteTypes: unexpected,
            generateFederatedTypes: unexpected,
            hashManifestZip: unexpected,
            runShell: unexpected,
          },
        ),
      /^Error: unreachable dependency: widget$/,
    );
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(confirmations.snapshot(), { installs: [], generations: [] });
  }
});
