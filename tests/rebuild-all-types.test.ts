import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import workerThreads, { type WorkerOptions } from "node:worker_threads";
import {
  createConfirmationStore,
  createLocalTypesInstallBatch,
  installLocalTypesArchive,
  installTypesArchive,
  sourceIdentity,
  treeFingerprint,
  type LocalTypesInstallTimings,
} from "../src/entities/federated-types/index.ts";
import { verifyArchiveBytes } from "../src/entities/federated-types/lib/archive.ts";
import { indexComparisonArchive } from "../src/entities/federated-types/lib/comparison-archive.ts";
import { disposeEvidenceWorker } from "../src/entities/federated-types/lib/evidence-worker-client.mts";
import {
  MAX_ARCHIVE_INDEX_ENTRIES,
  MAX_ARCHIVE_INDEX_EXPANDED_BYTES,
} from "../src/entities/federated-types/models/install.ts";
import {
  createProbeBook,
  discoverSource,
  putLinkResult,
  readAppFolder,
  remoteLink,
  scanWorkspace,
  type LocalApp,
} from "../src/entities/microfrontend/index.ts";
import { verifyTypeInstalls } from "../src/features/observe-types/lib/verify.ts";
import { rebuildAllTypes } from "../src/features/rebuild-types/lib/all.ts";
import {
  listCacheInputs,
  rebuildLocalArchive,
} from "../src/features/rebuild-types/lib/build-cache.ts";
import {
  compilerInputsFingerprint,
  needsPrivateSdkBuildInfo,
  parallelCompilerContext,
  prepareCompilerOutput,
  sdkBuildInfoBypass,
  sdkRetainsTypes,
  tspcApiProcessFailure,
} from "../src/features/rebuild-types/lib/compiler-inputs.ts";
import { stageTypesOutput } from "../src/features/rebuild-types/lib/generated-zip.ts";
import { inputsFingerprint } from "../src/features/rebuild-types/lib/inputs-fingerprint.ts";
import { rebuildTypes } from "../src/features/rebuild-types/lib/workflow.ts";
import {
  createRebuildAllReport,
  type RebuildAllContext,
  type RebuildAppStatus,
} from "../src/features/rebuild-types/models/all.ts";
import { TSPC_API_ENV } from "../src/features/rebuild-types/models/compiler-inputs.ts";
import {
  generateFederatedTypes,
  generateLocalFederatedTypes,
} from "../src/features/rebuild-types/lib/generate.mts";
import type {
  GenerationTimings,
  LocalGeneratedZip,
  LocalGenerationInput,
} from "../src/features/rebuild-types/models/generate.ts";
import { installRemoteTypes } from "../src/features/refetch-types/lib/remote.ts";
import { createLogger, safeError } from "../src/shared/lib/logging.ts";
import { isRecord } from "../src/shared/lib/record.ts";
import { noLog } from "../src/shared/config/logging.ts";
import { DiagnosticError } from "../src/shared/models/diagnostic-error.ts";
import { loadKnownApps } from "../src/widgets/mf-dashboard-tree/lib/known-apps.ts";
import { createAppParseCache } from "../src/widgets/mf-dashboard-tree/lib/app-parse-cache.ts";
import { resolveRebuildApps } from "../src/widgets/mf-dashboard-tree/lib/rebuild-apps.ts";
import { localApp } from "./support/app.ts";
import { zipFixture } from "./support/zip.ts";

function canInspectExistingOutputMetadata(): boolean {
  if (process.platform === "darwin") return true;
  if (process.platform !== "linux") return false;
  try {
    execFileSync("getfacl", ["--version"]);
    execFileSync("getfattr", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-workspace-types-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const decoder = path.join(root, "node_modules", "adm-zip");
  fs.mkdirSync(decoder, { recursive: true });
  fs.writeFileSync(
    path.join(decoder, "index.js"),
    `
const fs = require("node:fs");
const path = require("node:path");
module.exports = class {
  constructor(bytes) { this.content = bytes.subarray(4); }
  getEntries() { return [{ entryName: "index.d.ts", isDirectory: false }]; }
  extractAllTo(dir) { fs.writeFileSync(path.join(dir, "index.d.ts"), this.content); }
};
`,
  );
  const confirmations = createConfirmationStore();
  function app(name: string, port: number, overrides: Partial<LocalApp> = {}) {
    const folder = path.join(root, name);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "index.ts"), name);
    return localApp(name, folder, { port, ...overrides });
  }
  function context(apps: readonly LocalApp[], overrides: Partial<RebuildAllContext> = {}) {
    return {
      apps,
      confirmations,
      envMode: "development",
      rebuildCommand: "",
      refetchCommand: "",
      zipPathOverride: () => undefined,
      persist() {},
      ...overrides,
    } satisfies RebuildAllContext;
  }
  return { app, context, confirmations };
}

function writeZip(zipPath: string, content: string) {
  const bytes = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(content)]);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, bytes);
  return { zipPath, zipHash: createHash("sha256").update(bytes).digest("hex") };
}

function writeRemoteZip(zipPath: string, text: string) {
  const bytes = zipFixture([{ file: "index.d.ts", text }]);
  fs.writeFileSync(zipPath, bytes);
  return { zipPath, zipHash: createHash("sha256").update(bytes).digest("hex") };
}

function serveZip(t: TestContext, manifestUrl: string, zipPath: string, beforeZip?: () => void) {
  const publicPath = new URL(".", manifestUrl).href;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    if (String(input) === manifestUrl)
      return Response.json({ metaData: { publicPath, types: { zip: "types.zip" } } });
    assert.equal(String(input), `${publicPath}types.zip`);
    beforeZip?.();
    return new Response(fs.readFileSync(zipPath));
  });
}

function remote(app: LocalApp, alias = app.name) {
  return { alias, name: app.name, url: `http://localhost:${app.port}${app.manifestPath}` };
}

function typeFile(app: LocalApp, alias: string): string {
  return path.join(app.folder, app.typesFolder, alias, "index.d.ts");
}

const unused = {
  async runRebuildCommand() {
    throw new Error("unexpected rebuild command");
  },
  async installRemoteTypes() {
    throw new Error("unexpected HTTP request");
  },
};

function mockGeneration(write: (appDir: string) => LocalGeneratedZip) {
  return (input: LocalGenerationInput) =>
    rebuildLocalArchive(
      input,
      path.join(input.appDir, "dist", "@mf-types.zip"),
      { config: "", files: [] },
      async () => write(input.appDir),
    );
}

function installGeneratorFixture(folder: string, generate: string) {
  const typeScriptPackage = createRequire(import.meta.url).resolve("typescript/package.json");
  const modules = {
    "@module-federation/enhanced/index.js": "",
    "@module-federation/cli/index.js": "",
    "@module-federation/rsbuild-plugin/index.js":
      "module.exports = require(globalThis.__mfFixturePluginAlias);",
    "jiti/index.js": `
exports.createJiti = (_id, { alias }) => (file) => {
  globalThis.__mfFixturePluginAlias = alias["@module-federation/rsbuild-plugin"];
  return require(file);
};
`,
    "@module-federation/sdk/index.js": 'exports.TEMP_DIR = ".federation";',
    "typescript/package.json": JSON.stringify({
      version: "5.9.3",
      bin: { tsc: path.join(path.dirname(typeScriptPackage), "bin", "tsc") },
    }),
    "typescript/index.js": "",
    "@module-federation/dts-plugin/core.js": `
const path = require("node:path");
exports.retrieveRemoteConfig = ({ context, moduleFederationConfig }) => {
  const mapComponentsToExpose = Object.fromEntries(
    Object.entries(moduleFederationConfig.exposes).map(([name, file]) => [name, path.resolve(context, file)])
  );
  return {
    mapComponentsToExpose,
    tsConfig: {
      extends: path.join(context, "tsconfig.json"),
      include: [],
      exclude: [],
      files: Object.values(mapComponentsToExpose)
    }
  };
};
`,
    "@module-federation/dts-plugin/index.js": `
const fs = require("node:fs");
exports.isTSProject = () => true;
exports.normalizeDtsOptions = ({ dts }, _context, defaults) =>
  dts === false ? false : { generateTypes: defaults.defaultGenerateOptions, ...dts };
exports.normalizeGenerateTypesOptions = ({ context, dtsOptions, pluginOptions }) => {
  const { generateTypes } = dtsOptions;
  if (generateTypes === false) return undefined;
  if (generateTypes !== undefined && generateTypes !== true &&
      (generateTypes === null || typeof generateTypes !== "object")) {
    throw new TypeError("Unexpected type for mfOptions.dts.generateTypes");
  }
  return { remote: {
    context, moduleFederationConfig: pluginOptions, abortOnError: false, compileInChildProcess: true,
    ...generateTypes
  } };
};
exports.generateTypesAPI = async ({ dtsManagerOptions }) => {
  ${generate}
  await dtsManagerOptions.remote.afterGenerate?.();
};
`,
  };
  for (const [name, contents] of Object.entries(modules)) {
    const file = path.join(folder, "node_modules", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

test("bulk rebuild discovers the active Rslib profile and installs its types before the consumer", async (t) => {
  const f = fixture(t);
  const seed = f.app("designKit", 3000);
  fs.writeFileSync(
    path.join(seed.folder, "package.json"),
    JSON.stringify({ federation: { entry: "./index.ts" } }),
  );
  fs.writeFileSync(
    path.join(seed.folder, "rslib.config.ts"),
    `
import { defineConfig } from "@rslib/core";
import profile from "./mf-profile";
throw new Error("the extension must not execute this config");
export default defineConfig({
  lib: process.env.NODE_ENV === "development" ? [{ format: "esm" }, ...profile] : [{ format: "esm" }],
  output: { distPath: "dist/shared" },
});`,
  );
  fs.writeFileSync(
    path.join(seed.folder, "module-federation.config.ts"),
    `
import { federation } from "./package.json";
import shared from "external-runtime-config";
export default {
    name: "designKit",
    exposes: {
      ".": federation.entry,
      "./css?inline": "./style.css?inline",
      "./ignored": "./missing.ts?exclude-mf-dts",
      "./also-ignored": { import: ["./missing.ts?exclude-mf-dts"] },
      "./kept": { import: ["./index.ts"] },
    },
    dts: { generateTypes: { compilerInstance: "tspc", tsConfigPath: "types.json" } },
    shared,
};`,
  );
  fs.writeFileSync(
    path.join(seed.folder, "mf-profile.ts"),
    `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import federation from "./module-federation.config";
export default [{
  format: "mf",
  output: { distPath: { js: "assets" } },
  plugins: [[false, [pluginModuleFederation(federation)]]],
}];`,
  );
  const consumerSeed = f.app("reportingHost", 3004);
  fs.writeFileSync(
    consumerSeed.configFile,
    `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default { server: { port: 3004 }, plugins: [pluginModuleFederation({
  name: "reportingHost", dts: true, exposes: { ".": "./index.ts" },
  remotes: { "@fixture/design-kit": "designKit@http://localhost:3000/mf-manifest.json" },
})] };`,
  );
  const { designKit, reportingHost: consumer } = scanWorkspace(path.dirname(seed.folder));
  assert.ok(designKit);
  assert.ok(consumer);
  assert.equal(designKit.port, 3000);
  assert.equal(designKit.generatedZipPath, path.join(seed.folder, "dist/shared/@mf-types.zip"));
  installGeneratorFixture(
    seed.folder,
    `
const { compilerInstance, tsConfigPath, moduleFederationConfig: mf } = dtsManagerOptions.remote;
if (compilerInstance !== "tspc" || tsConfigPath !== "types.json" ||
    mf.exposes["."] !== "./index.ts" || mf.exposes["./css?inline"] !== "./style.css" ||
    "./ignored" in mf.exposes || "./also-ignored" in mf.exposes ||
    mf.exposes["./kept"].import[0] !== "./index.ts" || process.env.NODE_ENV !== "development") {
  throw new Error("the generator did not receive the resolved MF profile");
}
fs.mkdirSync("dist/shared", { recursive: true });
fs.writeFileSync("dist/shared/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, ...Buffer.from("current widget declarations")]));`,
  );
  const report = await rebuildAllTypes(f.context([consumer, designKit]), {
    ...unused,
    async generateLocalFederatedTypes(input) {
      if (input.name === "designKit") return generateLocalFederatedTypes(input);
      assert.equal(
        fs.readFileSync(typeFile(consumer, "@fixture/design-kit"), "utf8"),
        "current widget declarations",
      );
      return mockGeneration((dir) => writeZip(path.join(dir, "dist/@mf-types.zip"), "side menu"))(
        input,
      );
    },
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["designKit", "reportingHost"]);
  assert.deepEqual(report.installed, [{ consumer: "reportingHost", alias: "@fixture/design-kit" }]);
});

test("bulk rebuild skips an Rslib app whose exposes are all excluded from DTS", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 3000);
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({
      name: 'designKit',
      exposes: {
        './view': './index.ts?exclude-mf-dts',
        './widget': { import: ['./fallback.ts', './index.ts?exclude-mf-dts=true'] },
      },
    })] }] };`,
  );
  const app = readAppFolder(folder, "development");
  assert.ok(app?.generateTypes);
  const progress: string[] = [];
  const report = await rebuildAllTypes(
    f.context([app], {
      progress(name) {
        progress.push(name);
      },
    }),
    {
      ...unused,
      async generateLocalFederatedTypes() {
        throw new Error("unexpected generation for excluded exposes");
      },
    },
  );
  assert.equal(app.hasExposes, false);
  assert.deepEqual(progress, []);
  assert.deepEqual(report, { rebuilt: [], current: [], installed: [], skipped: [], failed: [] });
});

test("Rslib uses its configured project root for DTS and launch folder for env", async (t) => {
  const f = fixture(t);
  const { folder: launchFolder } = f.app("designKit", 9000);
  const folder = path.join(launchFolder, "project");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(launchFolder, "package.json"), '{"scripts":{"dev":"rslib mf-dev"}}');
  fs.writeFileSync(path.join(launchFolder, ".env.development"), "PORT=9200\n");
  fs.writeFileSync(path.join(folder, ".env.development"), "PORT=9300\n");
  const configFile = path.join(launchFolder, "rslib.config.ts");
  fs.writeFileSync(
    configFile,
    `export default {
    root: 'project', server: { port: process.env.PORT }, output: { distPath: 'artifacts' },
    lib: [{ format: 'mf', plugins: [pluginModuleFederation({ name: 'designKit', exposes: { '.': './index.ts' } })] }],
  };`,
  );
  fs.writeFileSync(path.join(folder, "index.ts"), "export const value = 1;");
  const roots = [{ name: "root", path: launchFolder }];
  const cache = createAppParseCache();
  const load = () =>
    loadKnownApps(roots, { designKit: { path: "." } }, "development", [], cache)[0];
  assert.equal(load()?.generateTypes, false);
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  const app = load();
  assert.equal(app?.folder, folder);
  assert.equal(app.launchFolder, launchFolder);
  assert.equal(app.port, 9200);
  assert.equal(app.generateTypes, true);
  assert.equal(app.consumeTypes, true);
  assert.equal(app.generatedZipPath, path.join(folder, "artifacts/@mf-types.zip"));
  installGeneratorFixture(
    launchFolder,
    `
if (fs.realpathSync(dtsManagerOptions.remote.context) !== fs.realpathSync(process.cwd()) ||
    !fs.existsSync("index.ts") || process.env.PORT !== "9200") {
  throw new Error("unexpected Rslib project root or env");
}
fs.mkdirSync("artifacts", { recursive: true });
fs.writeFileSync("artifacts/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, 1]));
  `,
  );
  const report = await rebuildAllTypes(f.context([app]), {
    ...unused,
    generateLocalFederatedTypes,
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["designKit"]);
  assert.ok(fs.existsSync(path.join(folder, "artifacts/@mf-types.zip")));
});

test("Rebuild All includes the Rslib target package manifest in its generation inputs", async (t) => {
  const f = fixture(t);
  const { folder: launcher } = f.app("launcher", 4380);
  const folder = path.join(launcher, "project");
  fs.mkdirSync(folder);
  fs.writeFileSync(
    path.join(launcher, "package.json"),
    '{"scripts":{"dev":"rslib mf-dev --root project"}}',
  );
  const manifest = path.join(folder, "package.json");
  fs.writeFileSync(manifest, '{"type":"module"}');
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(path.join(folder, "index.ts"), "export const value = 1;");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({
      name: 'widget', exposes: { '.': './index.ts' }
    })] }] };`,
  );
  const load = () => {
    const app = scanWorkspace(launcher).widget;
    assert.equal(app?.folder, folder);
    assert.ok(app.generateTypes);
    return app;
  };
  const run = (write: (appDir: string) => LocalGeneratedZip) =>
    rebuildAllTypes(f.context([load()]), {
      ...unused,
      generateLocalFederatedTypes: mockGeneration(write),
    });
  const write = (appDir: string) =>
    writeZip(path.join(appDir, "dist", "@mf-types.zip"), "declarations");
  assert.deepEqual((await run(write)).rebuilt, ["widget"]);
  assert.deepEqual((await run(write)).current, ["widget"]);
  fs.writeFileSync(manifest, '{"type":"commonjs"}');
  assert.deepEqual((await run(write)).rebuilt, ["widget"]);
  fs.unlinkSync(manifest);
  const report = await run((appDir) => {
    fs.writeFileSync(manifest, '{"type":"module"}');
    return write(appDir);
  });
  assert.deepEqual(report.rebuilt, []);
  assert.match(
    report.failed[0]?.reason ?? "",
    /build configuration changed during type generation/,
  );
});

test("Rebuild All detects changes to root dotenv used by dynamic DTS configs", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("widget", 4380);
  fs.writeFileSync(path.join(folder, "package.json"), '{"scripts":{"dev":"rsbuild dev"}}');
  fs.writeFileSync(
    path.join(folder, "rsbuild.config.ts"),
    `
    export default { plugins: [pluginModuleFederation({
      name: 'widget', exposes: { '.': './index.ts' }, dts: true
    })] };
  `,
  );
  const envFile = path.join(folder, ".env");
  fs.writeFileSync(envFile, "VALUE=first");
  const app = readAppFolder(folder, "development");
  assert.ok(app?.generateTypes);
  const report = await rebuildAllTypes(f.context([app]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      fs.writeFileSync(envFile, "VALUE=second");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), "type references the old value");
    }),
  });
  assert.deepEqual(report.rebuilt, []);
  assert.match(
    report.failed[0]?.reason ?? "",
    /build configuration changed during type generation/,
  );
  assert.equal(f.confirmations.generation(app.name), null);
});

test("Rebuild All fingerprints an in-package manifest symlink and refuses outside targets", (t) => {
  const f = fixture(t);
  const { folder: launcher } = f.app("launcher", 4380);
  const project = path.join(launcher, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(launcher, "package.json"),
    '{"scripts":{"dev":"rslib mf-dev --root project"}}',
  );
  fs.writeFileSync(path.join(project, "tsconfig.json"), "{}");
  fs.writeFileSync(path.join(project, "index.ts"), "export const value = 1;");
  fs.writeFileSync(
    path.join(project, "rslib.config.ts"),
    `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({ name: 'widget', exposes: { '.': './index.ts' } })] }] };`,
  );
  const manifest = path.join(project, "package.json");
  const metadata = path.join(project, "package-meta.json");
  fs.writeFileSync(metadata, '{"type":"module"}');
  fs.symlinkSync("package-meta.json", manifest, "file");
  const app = scanWorkspace(launcher).widget;
  assert.equal(app?.folder, project);
  const fingerprint = () => inputsFingerprint(app, f.context([app]), null, "fixture", []);
  const before = fingerprint();
  fs.writeFileSync(metadata, '{"type":"commonjs"}');
  assert.notEqual(fingerprint(), before);

  const outside = path.join(launcher, "outside.json");
  fs.writeFileSync(outside, '{"type":"module"}');
  fs.unlinkSync(manifest);
  fs.symlinkSync(outside, manifest, "file");
  const open = t.mock.method(fs, "openSync");
  const refused = fingerprint();
  fs.writeFileSync(outside, '{"type":"commonjs"}');
  open.mock.resetCalls();
  assert.equal(fingerprint(), refused);
  assert.ok(
    !open.mock.calls.some(({ arguments: [file] }) => file === fs.realpathSync.native(outside)),
  );
});

test("Rebuild All rejects dotenv edits and new priority configs after planning", async (t) => {
  const f = fixture(t);
  const { folder: first } = f.app("first", 4380);
  const { folder: second } = f.app("second", 4381);
  const root = path.dirname(first);
  const entry = path.join(second, ".env");
  for (const [name, folder] of [
    ["first", first],
    ["second", second],
  ]) {
    fs.writeFileSync(path.join(folder, "package.json"), '{"scripts":{"dev":"rslib mf-dev"}}');
    fs.writeFileSync(path.join(folder, ".env"), "FIXTURE_ENTRY=./index.ts\n");
    fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts","other.ts"]}');
    fs.writeFileSync(path.join(folder, "other.ts"), "export const other = 1;");
    fs.writeFileSync(
      path.join(folder, "rslib.config.ts"),
      `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({ name: '${name}', exposes: { '.': process.env.FIXTURE_ENTRY } })] }] };`,
    );
  }
  const load = () =>
    resolveRebuildApps(
      [{ name: "root", path: root }],
      {
        apps: { first: { path: "first" }, second: { path: "second" } },
        envMode: "development",
        ignorePaths: [],
        structure: "tree",
        extraManifestUrls: [],
      },
      noLog,
    ).apps;
  const generated: string[] = [];
  const run = (apps: LocalApp[], editDuringBuild?: () => void) =>
    rebuildAllTypes(f.context(apps), {
      ...unused,
      generateLocalFederatedTypes: mockGeneration((folder) => {
        generated.push(path.basename(folder));
        if (folder === first) editDuringBuild?.();
        return writeZip(path.join(folder, "dist", "@mf-types.zip"), "declarations");
      }),
    });
  const { first: a, second: b } = scanWorkspace(root);
  const report = await run([a, b], () => fs.writeFileSync(entry, "FIXTURE_ENTRY=./other.ts\n"));
  assert.deepEqual(generated, ["first"]);
  assert.deepEqual(report.rebuilt, ["first"]);
  assert.match(
    report.failed.find(({ app }) => app === "second")?.reason ?? "",
    /build configuration changed/,
  );
  assert.equal(f.confirmations.generation("second"), null);
  const stale = load();
  fs.writeFileSync(entry, "FIXTURE_ENTRY=./index.ts\n");
  assert.match(
    (await run(stale)).failed.find(({ app }) => app === "second")?.reason ?? "",
    /build configuration changed/,
  );
  assert.deepEqual((await run(load())).rebuilt, ["second"]);

  fs.writeFileSync(path.join(first, "index.ts"), "export const changed = 1;");
  fs.writeFileSync(path.join(second, "index.ts"), "export const changed = 2;");
  const preferredConfig = path.join(second, "rslib.config.mjs");
  const planned = load();
  assert.equal(
    planned.find(({ name }) => name === "second")?.configFile,
    path.join(second, "rslib.config.ts"),
  );
  const afterConfigAppeared = await run(planned, () => {
    fs.writeFileSync(
      preferredConfig,
      `export default {lib:[{format:'mf',plugins:[pluginModuleFederation({
        name:'second', exposes:{'.':'./other.ts'}
      })]}]};`,
    );
  });
  assert.deepEqual(afterConfigAppeared.rebuilt, ["first"]);
  assert.match(
    afterConfigAppeared.failed.find(({ app }) => app === "second")?.reason ?? "",
    /build configuration changed/,
  );
  const refreshed = load();
  assert.equal(refreshed.find(({ name }) => name === "second")?.configFile, preferredConfig);
  assert.deepEqual((await run(refreshed)).rebuilt, ["second"]);

  fs.unlinkSync(preferredConfig);
  fs.writeFileSync(path.join(second, "package.json"), '{"scripts":{"dev":"node server.js"}}');
  fs.writeFileSync(path.join(first, "index.ts"), "export const changed = 3;");
  const fallbackPlan = load();
  assert.equal(
    fallbackPlan.find(({ name }) => name === "second")?.configFile,
    path.join(second, "rslib.config.ts"),
  );
  const afterFallbackChanged = await run(fallbackPlan, () => {
    fs.writeFileSync(
      preferredConfig,
      `export default {lib:[{format:'mf',plugins:[pluginModuleFederation({
      name:'second', exposes:{'.':'./other.ts'}
    })]}]};`,
    );
  });
  assert.deepEqual(afterFallbackChanged.rebuilt, ["first"]);
  assert.match(afterFallbackChanged.failed[0]?.reason ?? "", /build configuration changed/);
  assert.equal(load().find(({ name }) => name === "second")?.configFile, preferredConfig);
});

test("Rebuild All rejects its old Rsbuild plan when the first Rslib config appears", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("widget", 4380);
  const rsbuild = path.join(folder, "rsbuild.config.ts");
  const rslib = path.join(folder, "rslib.config.mjs");
  fs.writeFileSync(path.join(folder, "package.json"), '{"scripts":{"dev":"node server.js"}}');
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(
    rsbuild,
    `export default { plugins: [pluginModuleFederation({
      name: 'widget', dts: true, exposes: { '.': './index.ts' }
    })] };`,
  );
  const load = () =>
    resolveRebuildApps(
      [{ name: "root", path: folder }],
      {
        apps: { widget: { path: "." } },
        envMode: "development",
        ignorePaths: [],
        extraManifestUrls: [],
        structure: "tree",
      },
      noLog,
    ).apps[0];
  const planned = load();
  assert.equal(planned.configFile, rsbuild);
  fs.writeFileSync(
    rslib,
    `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({
      name: 'widget', dts: true, exposes: { '.': './index.ts' }
    })] }] };`,
  );
  const generatedConfigs: string[] = [];
  const generate = mockGeneration((appDir) =>
    writeZip(path.join(appDir, "dist/@mf-types.zip"), "declarations"),
  );
  const run = (app: LocalApp) =>
    rebuildAllTypes(f.context([app]), {
      ...unused,
      generateLocalFederatedTypes(input) {
        generatedConfigs.push(input.configFile);
        return generate(input);
      },
    });
  const stale = await run(planned);
  assert.deepEqual(stale.rebuilt, []);
  assert.match(stale.failed[0]?.reason ?? "", /build configuration changed/);
  assert.deepEqual(generatedConfigs, []);
  assert.equal(f.confirmations.generation("widget"), null);

  const refreshed = load();
  assert.equal(refreshed.configFile, rslib);
  assert.deepEqual((await run(refreshed)).rebuilt, ["widget"]);
  assert.deepEqual(generatedConfigs, [rslib]);
});

test("Rebuild All validates the planned env directory by identity", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("widget", 4380);
  const selected = path.join(folder, "selected-env");
  const writeScript = (envDir: string) =>
    fs.writeFileSync(
      path.join(folder, "package.json"),
      JSON.stringify({ scripts: { dev: `rslib mf-dev --env-dir ${envDir}` } }),
    );
  writeScript("selected-env");
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `export default {
    server: {port: process.env.PORT},
    lib: [{format:'mf', plugins:[pluginModuleFederation({name:'widget', exposes:{'.':'./index.ts'}})]}]
  };`,
  );
  const load = () =>
    resolveRebuildApps(
      [{ name: "root", path: folder }],
      {
        apps: { widget: { path: "." } },
        envMode: "development",
        ignorePaths: [],
        extraManifestUrls: [],
        structure: "tree",
      },
      noLog,
    ).apps[0];
  const generate = t.mock.fn(
    mockGeneration((root) => writeZip(path.join(root, "dist/@mf-types.zip"), "declarations")),
  );
  const run = (app: LocalApp) =>
    rebuildAllTypes(f.context([app]), { ...unused, generateLocalFederatedTypes: generate });
  const missing = load();
  assert.equal(missing.port, 3000);
  fs.mkdirSync(selected);
  fs.writeFileSync(path.join(selected, ".env"), "PORT=3002\n");
  assert.match((await run(missing)).failed[0]?.reason ?? "", /build configuration changed/);
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(load().port, 3002);

  fs.renameSync(selected, path.join(folder, "first-env"));
  fs.mkdirSync(path.join(folder, "second-env"));
  fs.writeFileSync(path.join(folder, "second-env", ".env"), "PORT=3003\n");
  fs.symlinkSync(path.join(folder, "first-env"), selected, "junction");
  const linked = load();
  assert.equal(linked.port, 3002);
  fs.unlinkSync(selected);
  fs.symlinkSync(path.join(folder, "second-env"), selected, "junction");
  assert.match((await run(linked)).failed[0]?.reason ?? "", /build configuration changed/);
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(load().port, 3003);

  writeScript(".");
  assert.deepEqual((await run(load())).rebuilt, ["widget"]);
});

test("Rebuild All detects a rejected dotenv candidate becoming a file during generation", async (t) => {
  for (const kind of ["symlink", "directory"]) {
    await t.test(kind, async (t) => {
      const f = fixture(t);
      const { folder } = f.app("widget", 4380);
      fs.writeFileSync(path.join(folder, "package.json"), '{"scripts":{"dev":"rslib mf-dev"}}');
      fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
      fs.writeFileSync(path.join(folder, "other.ts"), "export const other = 1;");
      fs.writeFileSync(
        path.join(folder, "rslib.config.ts"),
        `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({
          name: 'widget', exposes: { '.': process.env.FIXTURE_ENTRY ?? './index.ts' }
        })] }] };`,
      );
      const envFile = path.join(folder, ".env");
      if (kind === "symlink") {
        const denied = path.join(path.dirname(folder), "denied.env");
        fs.writeFileSync(denied, "FIXTURE_ENTRY=./outside.ts\n");
        fs.symlinkSync(denied, envFile, "file");
      } else {
        fs.mkdirSync(envFile);
      }
      const app = readAppFolder(folder, "development");
      assert.ok(app?.generateTypes);
      assert.equal(app.launchEnvironment?.env.FIXTURE_ENTRY, undefined);
      const report = await rebuildAllTypes(f.context([app]), {
        ...unused,
        generateLocalFederatedTypes: mockGeneration((appDir) => {
          fs.rmSync(envFile, { recursive: true });
          fs.writeFileSync(envFile, "FIXTURE_ENTRY=./other.ts\n");
          return writeZip(path.join(appDir, "dist", "@mf-types.zip"), "old config");
        }),
      });
      assert.equal(
        readAppFolder(folder, "development")?.launchEnvironment?.env.FIXTURE_ENTRY,
        "./other.ts",
      );
      assert.deepEqual(report.rebuilt, []);
      assert.match(
        report.failed[0]?.reason ?? "",
        /build configuration changed during type generation/,
      );
      assert.equal(f.confirmations.generation(app.name), null);
    });
  }
});

test("Rebuild All notices when a higher-priority config helper becomes available", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("widget", 4380);
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(path.join(folder, "settings.js"), "export const port = 4380;");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `
    import { port } from "./settings";
    export default {
      server: { port },
      lib: [{ format: "mf", plugins: [pluginModuleFederation({
        name: "widget", exposes: { ".": "./index.ts" }
      })] }]
    };
  `,
  );
  const app = readAppFolder(folder, "development");
  assert.equal(app?.port, 4380);
  const report = await rebuildAllTypes(f.context([app]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      fs.writeFileSync(path.join(folder, "settings.ts"), "export const port = 4381;");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), "old config");
    }),
  });
  assert.equal(readAppFolder(folder, "development")?.port, 4381);
  assert.deepEqual(report.rebuilt, []);
  assert.match(
    report.failed[0]?.reason ?? "",
    /build configuration changed during type generation/,
  );
  assert.equal(f.confirmations.generation(app.name), null);
});

test("Rebuild All detects mode dotenv changes even when the dev script disables dotenv", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("widget", 4380);
  fs.writeFileSync(
    path.join(folder, "package.json"),
    '{"scripts":{"dev":"rsbuild dev --env-mode staging --no-env"}}',
  );
  fs.writeFileSync(
    path.join(folder, "rsbuild.config.ts"),
    `
    export default { plugins: [pluginModuleFederation({
      name: 'widget', exposes: { '.': './index.ts' }, dts: true
    })] };
  `,
  );
  const envFile = path.join(folder, ".env.staging.local");
  fs.writeFileSync(envFile, "FIXTURE_DTS_MODE=first");
  const app = readAppFolder(folder, "development");
  assert.equal(app?.launchEnvironment?.envMode, "staging");
  assert.equal(app.launchEnvironment.env.FIXTURE_DTS_MODE, undefined);
  const customZip = path.join(folder, "build", "@mf-types.zip");
  const report = await rebuildAllTypes(
    f.context([app], { rebuildCommand: "npm run build-types", zipPathOverride: () => customZip }),
    {
      ...unused,
      generateLocalFederatedTypes,
      async runRebuildCommand() {
        fs.writeFileSync(envFile, "FIXTURE_DTS_MODE=second");
        writeZip(customZip, "old config");
      },
    },
  );
  assert.deepEqual(report.rebuilt, []);
  assert.match(
    report.failed[0]?.reason ?? "",
    /build configuration changed during type generation/,
  );
  assert.equal(f.confirmations.generation(app.name), null);
});

test("Rebuild All detects a package boundary changing how a config helper resolves", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("widget", 4380);
  fs.writeFileSync(path.join(folder, "package.json"), "{}");
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(path.join(folder, "settings.ts"), "export const port = 4380;");
  fs.mkdirSync(path.join(folder, "config"));
  fs.writeFileSync(path.join(folder, "config", "helper.ts"), 'export { port } from "../settings";');
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `
    import { port } from "./config/helper";
    export default {
      server: { port },
      lib: [{ format: "mf", plugins: [pluginModuleFederation({
        name: "widget", exposes: { ".": "./index.ts" }
      })] }]
    };
  `,
  );
  const app = readAppFolder(folder, "development");
  assert.equal(app?.port, 4380);
  const report = await rebuildAllTypes(f.context([app]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      fs.writeFileSync(path.join(folder, "config", "package.json"), "{}");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), "old config");
    }),
  });
  assert.equal(readAppFolder(folder, "development")?.port, 3000);
  assert.deepEqual(report.rebuilt, []);
  assert.match(
    report.failed[0]?.reason ?? "",
    /build configuration changed during type generation/,
  );
  assert.equal(f.confirmations.generation(app.name), null);
});

test("Rebuild All hashes only bounded config inputs admitted by Discover", (t) => {
  const f = fixture(t);
  const { folder: launcher } = f.app("launcher", 8999);
  const { folder: project } = f.app("library", 9000);
  fs.writeFileSync(
    path.join(launcher, "package.json"),
    '{"scripts":{"dev":"rslib mf-dev --root ../library --config ../launcher/custom.ts"}}',
  );
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  const deniedEnv = path.join(project, ".env.local");
  const deniedImport = path.join(project, "data.json");
  const allowedEnv = path.join(launcher, ".env.local");
  fs.writeFileSync(deniedEnv, "PORT=9000");
  fs.writeFileSync(allowedEnv, "PORT=8000");
  fs.writeFileSync(deniedImport, '{"entry":"https://example.test/manifest.json"}');
  const helperDir = path.join(launcher, "helpers");
  const helper = path.join(helperDir, "routes.ts");
  fs.mkdirSync(helperDir);
  fs.writeFileSync(helper, 'export const route = "https://example.test/mf-manifest.json"');
  const config = path.join(launcher, "custom.ts");
  fs.writeFileSync(
    config,
    `import dotenv from 'dotenv';
     import fs from 'node:fs';
     import path from 'node:path';
     import { route } from './helpers/routes';
     import data from '../library/data.json';
     const local = dotenv.parse(fs.readFileSync(path.join(__dirname, '.env.local'), 'utf8'));
     export default { server: { port: local.PORT },
       lib:[{format:'mf',plugins:[pluginModuleFederation({
         name:'library', remotes: { local: route, denied: data.entry }
       })]}] };`,
  );
  const app = loadKnownApps(
    [{ name: "root", path: path.dirname(project) }],
    { library: { path: "launcher" } },
    "development",
  )[0];
  assert.equal(app?.folder, project);
  assert.equal(app.port, 8000);
  assert.ok(app.configDependencies?.includes(deniedImport));
  assert.deepEqual(
    app.remotes.map(({ url }) => url),
    ["https://example.test/mf-manifest.json", null],
  );
  const context = f.context([app]);
  const fingerprint = () => inputsFingerprint(app, context, null, "tsconfig", []);
  const original = fingerprint();
  fs.writeFileSync(deniedEnv, "PORT=9001");
  fs.writeFileSync(deniedImport, "{}");
  const open = t.mock.method(fs, "openSync");
  const opened = () => open.mock.calls.map(({ arguments: [file] }) => String(file));
  const canonical = (file: string) =>
    path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  assert.equal(fingerprint(), original);
  assert.ok(
    !opened().some((file) => file === canonical(deniedEnv) || file === canonical(deniedImport)),
  );
  assert.ok(app.configInputs?.some(({ file }) => file === allowedEnv));

  fs.writeFileSync(allowedEnv, "PORT=8001");
  assert.notEqual(fingerprint(), original);
  fs.writeFileSync(allowedEnv, "PORT=8000");
  fs.appendFileSync(config, "\n// changed");
  const changed = fingerprint();
  assert.notEqual(changed, original);

  const originalHelper = canonical(helper);
  fs.renameSync(helperDir, path.join(launcher, "original-helpers"));
  const outsideHelper = path.join(project, "routes.ts");
  fs.writeFileSync(outsideHelper, "export const route = 'private'");
  fs.symlinkSync(project, helperDir, "dir");
  open.mock.resetCalls();
  assert.notEqual(fingerprint(), changed);
  assert.ok(!opened().includes(originalHelper) && !opened().includes(canonical(outsideHelper)));
});

test("built-in Rslib DTS honors the Discover package boundary for dotenv", async (t) => {
  const f = fixture(t);
  const { folder: launcher } = f.app("launcher", 8999);
  const { folder } = f.app("widget", 9000);
  const workspaceRoot = path.dirname(folder);
  fs.writeFileSync(
    path.join(launcher, "package.json"),
    '{"scripts":{"dev":"rslib mf-dev --root ../widget"}}',
  );
  fs.writeFileSync(path.join(folder, "package.json"), "{}");
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  const dotenv = path.join(folder, ".env.local");
  fs.writeFileSync(dotenv, "FIXTURE_ENTRY=./index.ts\n");
  const configFile = path.join(folder, "rslib.config.ts");
  fs.writeFileSync(
    configFile,
    `import * as dotenv from 'dotenv';
     import * as fs from 'node:fs';
     import * as path from 'node:path';
     const local = dotenv.parse(fs.readFileSync(path.join(__dirname,'.env.local'), 'utf8'));
     export default { lib:[{format:'mf',plugins:[pluginModuleFederation({
       name:'widget', exposes:{'.':local.FIXTURE_ENTRY},
       dts:{generateTypes:true,consumeTypes:false},
     })]}] };`,
  );
  installGeneratorFixture(
    folder,
    `
if (dtsManagerOptions.remote.moduleFederationConfig.exposes['.'] !== './index.ts') {
  throw new Error('unexpected exposed entry');
}
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/@mf-types.zip', Buffer.from([0x50, 0x4b, 3, 4, 1]));
    `,
  );
  const discovered = loadKnownApps(
    [{ name: "root", path: workspaceRoot }],
    { widget: { path: "launcher" } },
    "development",
  )[0];
  assert.equal(discovered?.launchFolder, launcher);
  assert.equal(discovered.launchEnvironment?.allowLocalEnv, false);
  const context = f.context([discovered]);
  const fingerprint = await inputsFingerprint(discovered, context, null, "tsconfig", []);
  fs.writeFileSync(dotenv, "FIXTURE_ENTRY=./another.ts\n");
  assert.equal(await inputsFingerprint(discovered, context, null, "tsconfig", []), fingerprint);
  fs.writeFileSync(dotenv, "FIXTURE_ENTRY=./index.ts\n");

  const runAll = (app: LocalApp) =>
    rebuildAllTypes(f.context([app]), { ...unused, generateLocalFederatedTypes });
  const rejected = /Could not resolve Module Federation\.exposes\.\. statically/;
  const report = await runAll(discovered);
  assert.deepEqual(report.rebuilt, []);
  assert.equal(report.failed.length, 1);
  assert.match(report.failed[0].reason, rejected);
  t.mock.method(globalThis, "fetch", unused.installRemoteTypes);
  await assert.rejects(
    rebuildTypes(discovered.name, {
      apps: [discovered],
      book: createProbeBook(),
      confirmations: f.confirmations,
      published: new Map(),
      settings: {
        "mf-dashboard.scripts.start": "dev",
        rebuildCommand: "",
        envMode: "development",
      },
      refetchCommand: () => "",
      persist() {},
      rebuilt: () => assert.fail("denied dotenv must not produce a declaration archive"),
    }),
    rejected,
  );
  const zip = path.join(folder, "dist", "@mf-types.zip");
  assert.equal(fs.existsSync(zip), false);

  const local = readAppFolder(folder, "development");
  assert.ok(local);
  const allowed = await runAll(local);
  assert.deepEqual(allowed.failed, []);
  assert.deepEqual(allowed.rebuilt, ["widget"]);
  assert.ok(fs.existsSync(zip));
});

test("built-in Rslib DTS rejects a config directory rebound after Discover", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("library", 9000);
  const configDir = path.join(folder, "config");
  const replacement = path.join(path.dirname(folder), "replacement");
  fs.writeFileSync(
    path.join(folder, "package.json"),
    '{"scripts":{"dev":"rslib mf-dev --config config/rslib.config.ts"}}',
  );
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  const config = `import * as dotenv from 'dotenv';
    import * as fs from 'node:fs';
    import * as path from 'node:path';
    const local = dotenv.parse(fs.readFileSync(path.join(__dirname,'.env.local'), 'utf8'));
    export default { lib:[{format:'mf',plugins:[pluginModuleFederation({
      name:'library', exposes:{'.':local.FIXTURE_ENTRY},
      dts:{generateTypes:true,consumeTypes:false},
    })]}] };`;
  for (const dir of [configDir, replacement]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "rslib.config.ts"), config);
    fs.writeFileSync(path.join(dir, ".env.local"), "FIXTURE_ENTRY=./index.ts\n");
  }
  fs.writeFileSync(path.join(replacement, "package.json"), "{}");
  installGeneratorFixture(
    folder,
    `fs.mkdirSync('dist', { recursive: true });
     fs.writeFileSync('dist/@mf-types.zip', Buffer.from([0x50, 0x4b, 3, 4, 1]));`,
  );
  const app = readAppFolder(folder, "development");
  assert.ok(app);
  const run = () => rebuildAllTypes(f.context([app]), { ...unused, generateLocalFederatedTypes });
  const before = await run();
  assert.deepEqual(before.failed, []);
  assert.deepEqual(before.rebuilt, ["library"]);

  fs.renameSync(configDir, path.join(folder, "previous-config"));
  fs.symlinkSync(replacement, configDir, "dir");
  const after = await run();
  assert.deepEqual(after.rebuilt, []);
  assert.equal(after.failed.length, 1);
  assert.match(after.failed[0].reason, /Could not resolve the Rslib MF profile/);
});

test("Rslib generates local declarations with unresolved remotes when extraction is off", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  const configFile = path.join(folder, "rslib.config.ts");
  const writeConfig = (extract: boolean, origin = "process.env.HOST_ORIGIN") =>
    fs.writeFileSync(
      configFile,
      `export default { lib: [{ format: 'mf', plugins: [pluginModuleFederation({
      name: 'designKit', exposes: { '.': './index.ts' },
      remotes: { host: \`host@\${${origin}}/mf-manifest.json\` },
      dts: { generateTypes: { extractRemoteTypes: ${extract} } },
    })] }] };`,
    );
  installGeneratorFixture(
    folder,
    `
const { extractRemoteTypes, moduleFederationConfig: { remotes } } = dtsManagerOptions.remote;
if (extractRemoteTypes ? remotes.host !== "host@http://localhost:9001/mf-manifest.json" : remotes !== undefined) {
  throw new Error("unexpected remotes passed to DTS");
}
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, ...Buffer.from(String(extractRemoteTypes))]));
  `,
  );
  const generate = () =>
    generateLocalFederatedTypes({
      appDir: folder,
      configFile,
      name: "designKit",
      bundler: "rslib",
      envMode: "development",
      env: {},
      workspaceFingerprint: "workspace",
    });
  writeConfig(false);
  assert.equal(readAppFolder(folder, "development")?.remotes[0]?.url, null);
  assert.ok(fs.existsSync((await generate()).zipPath));
  writeConfig(true);
  await assert.rejects(generate(), /Could not resolve Module Federation\.remotes\.host statically/);
  writeConfig(true, JSON.stringify("http://localhost:9001"));
  assert.ok(fs.existsSync((await generate()).zipPath));
});

test("Rslib DTS bounds shared objects and repeated text before calling the SDK", async (t) => {
  const { folder } = fixture(t).app("widget", 9000);
  const configFile = path.join(folder, "rslib.config.ts");
  const writeConfig = (bindings: string, payload: string, expose = "'./index.ts'") =>
    fs.writeFileSync(
      configFile,
      `export default ((${bindings}) => ({ lib: [{ format: 'mf', plugins: [pluginModuleFederation({
        name: 'widget', exposes: { '.': ${expose} },
        dts: { generateTypes: true, extraOptions: { payload: ${payload} } },
      })] }] }))();`,
    );
  installGeneratorFixture(
    folder,
    `
const payload = dtsManagerOptions.remote.moduleFederationConfig.dts.extraOptions.payload;
if (JSON.stringify(payload) !== '["leaf","leaf"]') throw new Error('unexpected DTS payload');
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, 1]));
`,
  );
  const generate = () =>
    generateLocalFederatedTypes({
      appDir: folder,
      configFile,
      name: "widget",
      bundler: "rslib",
      envMode: "development",
      env: {},
      workspaceFingerprint: "workspace",
    });
  const nested = Array.from({ length: 15 }, (_, i) => `p${i + 1}={a:p${i},b:p${i}}`);
  writeConfig(["p0={}", ...nested].join(","), "p15");
  const limit =
    /Static Module Federation options exceed the DTS conversion limit.*Set mf-dashboard\.commands\.rebuildTypes/;
  await assert.rejects(generate(), limit);

  writeConfig(
    `text=${JSON.stringify("x".repeat(32 * 1024))}`,
    `[${Array(33).fill("text").join(",")}]`,
  );
  await assert.rejects(generate(), limit);

  writeConfig(
    `text='leaf', query=${JSON.stringify("x".repeat(65 * 1024))}`,
    "[text,text]",
    "'./index.ts?' + query",
  );
  await assert.rejects(generate(), /Could not resolve Module Federation\.exposes statically/);

  writeConfig("text='leaf'", "[text,text]");
  assert.ok(fs.existsSync((await generate()).zipPath));
});

test("Rslib rebuild uses an explicit DTS output even when the bundler output is unresolved", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  const configFile = path.join(folder, "rslib.config.ts");
  const writeConfig = (generateTypes: boolean | { outputDir: string }) =>
    fs.writeFileSync(
      configFile,
      `import { resolve } from 'node:path';
      export default {
        output: { distPath: { root: resolve('dist', 'js') } },
        lib: [{ format: 'mf', plugins: [pluginModuleFederation({
          name: 'designKit', exposes: { '.': './index.ts' },
          dts: { generateTypes: ${JSON.stringify(generateTypes)} },
        })] }],
      };`,
    );
  installGeneratorFixture(
    folder,
    `
const outputDir = dtsManagerOptions.remote.outputDir;
if (outputDir !== 'artifacts') throw new Error('unexpected DTS output');
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(outputDir + '/@mf-types.zip', Buffer.from([0x50, 0x4b, 3, 4, 1]));
`,
  );
  const generate = () =>
    generateLocalFederatedTypes({
      appDir: folder,
      configFile,
      name: "designKit",
      bundler: "rslib",
      envMode: "development",
      env: {},
      workspaceFingerprint: "workspace",
    });
  writeConfig({ outputDir: "artifacts" });
  const zipPath = path.join(folder, "artifacts", "@mf-types.zip");
  assert.equal(readAppFolder(folder, "development")?.generatedZipPath, zipPath);
  assert.equal((await generate()).zipPath, zipPath);
  assert.ok(fs.existsSync(zipPath));
  writeConfig(true);
  await assert.rejects(generate(), /Could not resolve output\.distPath/);
});

test("an inactive Rslib profile does not publish its federation helper as an app", (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  fs.writeFileSync(
    path.join(folder, "module-federation.config.ts"),
    `export default { name: "designKit", dts: true, exposes: { ".": "./index.ts" } };`,
  );
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `
import { defineConfig } from "@rslib/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import federation from "./module-federation.config";
export default defineConfig({ lib: process.env.NODE_ENV === "production"
  ? [{ format: "esm" }]
  : [{ format: "mf", plugins: [pluginModuleFederation(federation)] }]
});`,
  );
  const pkg = path.join(folder, "package.json");
  fs.writeFileSync(pkg, JSON.stringify({ scripts: { dev: "rslib mf-dev" } }));
  assert.equal(readAppFolder(folder, "development")?.name, "designKit");
  fs.writeFileSync(
    pkg,
    JSON.stringify({ scripts: { dev: "cross-env NODE_ENV=production rslib mf-dev" } }),
  );
  assert.equal(readAppFolder(folder, "development"), null);
  assert.equal(
    readAppFolder(folder, "development", undefined, undefined, undefined, "dev", "rslib.config.ts"),
    null,
  );
  assert.deepEqual(Object.keys(scanWorkspace(folder)), []);
});

test("an explicitly selected Rslib factory receives the dev command and env mode", (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  fs.writeFileSync(
    path.join(folder, "custom.config.ts"),
    `
import { defineConfig } from "@rslib/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default defineConfig(({ command, envMode }) => ({
  lib: command === "mf-dev" && envMode === "testing" && process.env.NODE_ENV === "development"
    ? [{ format: "mf", plugins: [pluginModuleFederation({ name: "designKit", dts: true })] }]
    : [{ format: "esm" }],
  server: { port: 9000 },
}));`,
  );
  const app = readAppFolder(
    folder,
    "testing",
    "designKit",
    undefined,
    undefined,
    "dev",
    "custom.config.ts",
  );
  assert.equal(app?.name, "designKit");
  assert.equal(app?.port, 9000);
});

test("Rslib reads and tracks env files in priority order and honors --no-env", (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  const pkg = path.join(folder, "package.json");
  const writeScript = (dev: string) => fs.writeFileSync(pkg, JSON.stringify({ scripts: { dev } }));
  writeScript("rslib mf-dev --env-mode testing");
  const values = {
    ".env": "MF_NAME=designKit\nBASE_ONLY=base\nPORT=9001\n",
    ".env.local": "LOCAL_ONLY=local\nPORT=9002\n",
    ".env.testing": "PORT=9003\n",
    ".env.testing.local": "PORT=9004\n",
  };
  for (const [name, value] of Object.entries(values))
    fs.writeFileSync(path.join(folder, name), value);
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default {
  lib: [{ format: "mf", plugins: [pluginModuleFederation({ name: process.env.MF_NAME, dts: true })] }],
  server: { port: process.env.PORT },
};`,
  );
  const dependencies = new Set<string>();
  const app = readAppFolder(folder, "development", undefined, dependencies);
  assert.equal(app?.name, "designKit");
  assert.equal(app?.port, 9004);
  assert.equal(app?.launchEnvironment?.env.BASE_ONLY, "base");
  assert.equal(app?.launchEnvironment?.env.LOCAL_ONLY, "local");
  for (const name of Object.keys(values))
    assert.ok(dependencies.has(path.join(folder, name)), name);

  for (const [args, enabled] of [
    ["mf-dev --env-mode testing --no-env", false],
    ["mf-dev --env-mode testing --env=false", false],
    ["mf-dev --env-mode testing --env false", false],
    ["mf-dev --env-mode testing --env=true", true],
    ["mf-dev --env-mode testing --no-env --env=true", true],
    ["mf-dev --env-mode testing --env=true --no-env", false],
    ["mf-dev --env-mode testing --env=false --env=false", true],
    ["mf-dev --env-mode testing -- --env=false", true],
    ["--env-mode testing --env mf-dev", true],
    ["--env-mode testing --env false mf-dev", false],
  ] as const) {
    writeScript(`cross-env MF_NAME=designKit rslib ${args}`);
    const found = readAppFolder(folder, "development");
    assert.equal(found?.name, "designKit", args);
    assert.equal(found?.port, enabled ? 9004 : 3000, args);
    assert.equal(found.launchEnvironment?.env.BASE_ONLY, enabled ? "base" : undefined, args);
  }
});

test("Rslib expands merged dotenv values with the selected launch environment", (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  fs.writeFileSync(
    path.join(folder, "package.json"),
    '{"scripts":{"dev":"cross-env PREFIX=remote rslib mf-dev --env-mode review"}}',
  );
  fs.writeFileSync(
    path.join(folder, ".env"),
    [
      "PREFIX=base",
      "SUFFIX=local",
      "MF_NAME=${PREFIX}_$SUFFIX",
      "PORT=${UNSET_PORT:-9002}",
      "ALTERNATE=${PREFIX:+enabled}",
      "LITERAL=\\$PREFIX",
      "LITERAL_COPY=$LITERAL",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(folder, ".env.review"), "SUFFIX=dev\n");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `export default {
    server: { port: process.env.PORT },
    lib: [{ format: 'mf', plugins: [pluginModuleFederation({ name: process.env.MF_NAME })] }],
  };`,
  );
  const { remote_dev: app } = scanWorkspace(folder);
  assert.equal(app?.port, 9002);
  assert.equal(app.launchEnvironment?.env.ALTERNATE, "enabled");
  assert.equal(app.launchEnvironment?.env.LITERAL, "$PREFIX");
  assert.equal(app.launchEnvironment?.env.LITERAL_COPY, "$PREFIX");
  assert.equal(app.launchEnvironment?.env.PREFIX, "remote");
});

test("Rslib uses dotenv NODE_ENV for the profile and its factory mode without --env-mode", (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  const pkg = path.join(folder, "package.json");
  fs.writeFileSync(
    pkg,
    '{"scripts":{"dev":"cross-env NODE_ENV=development LABEL=fromLaunch rslib mf-dev"}}',
  );
  fs.writeFileSync(path.join(folder, ".env.development"), "NODE_ENV=production\nLABEL=fromFile\n");
  fs.writeFileSync(path.join(folder, ".env.production"), "NODE_ENV=test\n");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `
    export default defineConfig(({ envMode }) => ({
      lib: [{ format: 'mf', plugins: [pluginModuleFederation({
        name: envMode + '-' + process.env.NODE_ENV + '-' + process.env.LABEL,
      })] }],
    }));`,
  );
  const app = readAppFolder(folder, "dashboard-mode");
  assert.equal(app?.name, "production-production-fromLaunch");
  assert.equal(app.launchEnvironment?.envMode, "production");
});

test("Rslib discovery honors the launch context and defaults DTS on for TypeScript", (t) => {
  const f = fixture(t);
  const { folder } = f.app("designKit", 9000);
  const pkg = path.join(folder, "package.json");
  const script = "cross-env MF_NAME=designKit rslib mf-dev --env-mode testing";
  fs.writeFileSync(pkg, JSON.stringify({ scripts: { dev: script } }));
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  fs.writeFileSync(
    path.join(folder, "rslib.config.ts"),
    `
import { defineConfig } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default defineConfig(({ envMode }) => ({
  lib: envMode === "testing" && process.env.NODE_ENV === "development"
    ? [{ format: "mf", plugins: [pluginModuleFederation({ name: process.env.MF_NAME, exposes: { ".": "./index.ts" } })] }]
    : [{ format: "esm" }],
}));`,
  );
  const read = () =>
    readAppFolder(
      folder,
      "development",
      "designKit",
      undefined,
      undefined,
      "dev",
      "rslib.config.ts",
    );
  const app = read();
  assert.equal(app?.name, "designKit");
  assert.equal(app?.generateTypes, true);
  assert.equal(app?.generatedZipPath, path.join(folder, "dist/@mf-types.zip"));
  assert.equal(app?.launchEnvironment?.env.MF_NAME, "designKit");
  fs.writeFileSync(
    pkg,
    JSON.stringify({
      scripts: { dev: script.replace("cross-env", "cross-env NODE_ENV=production") },
    }),
  );
  assert.equal(read(), null);
});

test("bulk rebuild uses the Rsbuild server route unless a manifest path is configured", async (t) => {
  const f = fixture(t);
  const seed = f.app("fixture-library", 53941);
  const source = `
    import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
    export default {
      server: { port: ${seed.port}, base: "/dev-fixture/" },
      output: { assetPrefix: import.meta.env.FIXTURE_PUBLIC_PATH },
      plugins: [pluginModuleFederation({ name: "${seed.name}",
        manifest: { fileName: "fixture-manifest.json" },
        exposes: { "./index": "./index.ts" }, dts: { generateTypes: true, consumeTypes: false }
      })]
    };
  `;
  fs.writeFileSync(seed.configFile, source);
  fs.writeFileSync(
    path.join(seed.folder, ".env.development"),
    "FIXTURE_PUBLIC_PATH=/public-fixture/\n",
  );
  const load = (manifestPath?: string) =>
    loadKnownApps(
      [{ name: "fixture-root", path: seed.folder }],
      { [seed.name]: { path: ".", manifestPath } },
      "development",
    )[0];
  const producer = load();
  const expectedPath = "/dev-fixture/fixture-manifest.json";
  assert.equal(producer?.manifestPath, expectedPath);
  const explicitPath = "/public-fixture/fixture-manifest.json";
  assert.equal(load(explicitPath)?.manifestPath, explicitPath);
  const consumer = f.app("fixture-client", 53942, {
    generateTypes: false,
    consumeTypes: true,
    remotes: [{ ...remote(seed), url: `http://localhost:${seed.port}${expectedPath}` }],
  });
  const report = await rebuildAllTypes(f.context([consumer, producer]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) =>
      writeZip(path.join(appDir, "dist", "@mf-types.zip"), "fixture declarations"),
    ),
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.installed, [{ consumer: consumer.name, alias: producer.name }]);

  fs.writeFileSync(seed.configFile, source.replace(', base: "/dev-fixture/"', ""));
  assert.equal(readAppFolder(seed.folder, "development")?.manifestPath, "/fixture-manifest.json");
});

test("bulk rebuild installs types from a local ZIP through the Rsbuild dev asset route", async (t) => {
  const f = fixture(t);
  const seed = f.app("fixture-asset-library", 53951);
  fs.writeFileSync(
    seed.configFile,
    `
    import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
    export default {
      server: { port: ${seed.port}, base: "/fixture-app/" },
      dev: { assetPrefix: process.env.FIXTURE_DEV_ASSETS },
      output: { assetPrefix: "/published-fixture/" },
      plugins: [pluginModuleFederation({ name: "${seed.name}",
        manifest: { filePath: "metadata", fileName: "entry" },
        exposes: { "./index": "./index.ts" }, dts: { generateTypes: true, consumeTypes: false }
      })]
    };
    `,
  );
  fs.writeFileSync(
    path.join(seed.folder, ".env.development"),
    "FIXTURE_DEV_ASSETS=/fixture-app/assets/\n",
  );
  const [producer] = loadKnownApps(
    [{ name: "fixture-root", path: seed.folder }],
    { [seed.name]: { path: "." } },
    "development",
  );
  assert.ok(producer);
  assert.equal(producer.manifestPath, "/fixture-app/metadata/entry.json");

  const consumer = f.app("fixture-asset-client", 53952, {
    consumeTypes: true,
    remotes: [
      {
        ...remote(seed),
        url: `http://localhost:${seed.port}/fixture-app/assets/metadata/entry.json`,
      },
    ],
  });
  const declaration = 'export declare const source: "offline";';
  const report = await rebuildAllTypes(f.context([consumer, producer]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      if (appDir === consumer.folder)
        assert.equal(fs.readFileSync(typeFile(consumer, producer.name), "utf8"), declaration);
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), declaration);
    }),
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, [producer.name, consumer.name]);
  assert.deepEqual(report.installed, [{ consumer: consumer.name, alias: producer.name }]);
});

test("offline workspace rebuild installs dependencies before generation and visits a shared producer once", async (t) => {
  const f = fixture(t);
  const leaf = f.app("leaf", 4501);
  const leafAlias = "@fixture/leaf";
  const middle = f.app("middle", 4502, { consumeTypes: true, remotes: [remote(leaf, leafAlias)] });
  const shell = f.app("a-shell", 4503, {
    hasExposes: false,
    consumeTypes: true,
    remotes: [remote(middle)],
  });
  const editor = f.app("editor", 4504, {
    generateTypes: false,
    consumeTypes: true,
    remotes: [remote(leaf, "shared")],
  });
  fs.writeFileSync(path.join(leaf.folder, "tsconfig.json"), '{"extends":"./tsconfig.base.json"}');
  const inherited = path.join(leaf.folder, "tsconfig.base.json");
  fs.writeFileSync(inherited, '{"compilerOptions":{"strict":false}}');
  const calls: string[] = [];
  const io = {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      const name = path.basename(appDir);
      calls.push(name);
      const input = name === "middle" ? fs.readFileSync(typeFile(middle, leafAlias), "utf8") : "";
      const source = fs.readFileSync(path.join(appDir, "index.ts"), "utf8");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), `${source}${input}`);
    }),
  };
  const context = f.context([editor, middle, shell, leaf]);
  const first = await rebuildAllTypes(context, io);
  assert.deepEqual(first.failed, []);
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(first.rebuilt, ["leaf", "middle"]);
  assert.deepEqual(calls, ["leaf", "middle"]);
  assert.equal(first.installed.length, 3);
  assert.equal(fs.readFileSync(typeFile(shell, "middle"), "utf8"), "middleleaf");
  assert.equal(fs.readFileSync(typeFile(editor, "shared"), "utf8"), "leaf");

  const persisted = createConfirmationStore(f.confirmations.snapshot());
  const second = await rebuildAllTypes({ ...context, confirmations: persisted }, io);
  assert.deepEqual(second.current, ["leaf", "middle"]);
  assert.deepEqual(second.installed, []);
  assert.deepEqual(calls, ["leaf", "middle"]);

  fs.rmSync(path.dirname(typeFile(shell, "middle")), { recursive: true });
  const repaired = await rebuildAllTypes({ ...context, confirmations: persisted }, io);
  assert.deepEqual(repaired.rebuilt, []);
  assert.deepEqual(repaired.installed, [{ consumer: "a-shell", alias: "middle" }]);
  assert.equal(fs.readFileSync(typeFile(shell, "middle"), "utf8"), "middleleaf");

  fs.writeFileSync(path.join(leaf.folder, "index.ts"), "changed leaf");
  const changed = await rebuildAllTypes({ ...context, confirmations: persisted }, io);
  assert.deepEqual(changed.rebuilt, ["leaf", "middle"]);
  assert.equal(fs.readFileSync(typeFile(shell, "middle"), "utf8"), "middlechanged leaf");

  fs.writeFileSync(inherited, '{"compilerOptions":{"strict":true}}');
  const reconfigured = await rebuildAllTypes({ ...context, confirmations: persisted }, io);
  assert.deepEqual(reconfigured.rebuilt, ["leaf"]);
  assert.deepEqual(reconfigured.current, ["middle"]);
  assert.deepEqual(reconfigured.installed, []);
});

test("the built-in tsc generator reuses a ZIP confirmed with the 0.2.0 cache key", async (t) => {
  const { folder, name } = fixture(t).app("catalog", 4501);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    configFile,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog",
  exposes: { ".": "./index.ts" },
  dts: { generateTypes: { generateAPITypes: true } }
})] };
`,
  );
  installGeneratorFixture(folder, 'throw new Error("the verified ZIP should be reused");');
  const compilerPackage = createRequire(configFile).resolve("typescript/package.json");
  const tsc = path.join(path.dirname(compilerPackage), "fixture-tsc.cjs");
  const source = path.join(folder, "index.ts");
  const compilerCalls = path.join(folder, "compiler-calls");
  fs.writeFileSync(compilerPackage, JSON.stringify({ bin: { tsc: path.basename(tsc) } }));
  fs.writeFileSync(
    tsc,
    `
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (JSON.stringify(args.slice(0, -1)) !== '["--listFilesOnly","--generateTrace","null","--pretty","false","--project"]')
  throw new Error("unexpected compiler arguments");
appendFileSync(${JSON.stringify(compilerCalls)}, "list\\n");
console.log(${JSON.stringify(source)});
`,
  );

  const tsconfig = JSON.stringify({
    extends: path.join(folder, "tsconfig.json"),
    include: [],
    exclude: [],
    files: [source],
  });
  const workspaceFingerprint = "0.2.0-fixture";
  const config = JSON.stringify([tsconfig, { ".": source }, true]);
  const key = createHash("sha256").update(JSON.stringify([workspaceFingerprint, config]));
  for (const file of [compilerPackage, tsc, source]) {
    key
      .update(JSON.stringify(file))
      .update(createHash("sha256").update(fs.readFileSync(file)).digest());
  }
  const zip = writeZip(path.join(folder, "dist", "@mf-types.zip"), "cached types");
  const confirmed = { ...zip, inputsFingerprint: key.digest("hex") };
  const result = await generateLocalFederatedTypes({
    appDir: folder,
    configFile,
    envMode: "development",
    name,
    workspaceFingerprint,
    confirmed,
  });
  assert.equal(result.cacheReason, "cache-hit");
  assert.equal(result.inputsFingerprint, confirmed.inputsFingerprint);
  assert.equal(fs.readFileSync(compilerCalls, "utf8"), "list\n");
});

test("direct SDK builds isolate tsc and tspc state even when ZIP reuse is unavailable", async (t) => {
  const { folder } = fixture(t).app("catalog", 4501);
  const fromApp = createRequire(path.join(folder, "package.json"));
  const modules = path.join(folder, "node_modules");
  installGeneratorFixture(folder, "");
  fs.writeFileSync(
    path.join(modules, "@module-federation/dts-plugin/package.json"),
    '{"version":"2.9.0"}',
  );
  const tspc = { compilerInstance: "tspc" };
  for (const [version, remote, expected] of [
    ["5.9.2", tspc, true],
    ["5.9.3", { compilerInstance: "tspc --skipLibCheck true" }, true],
    ["5.9.3", { ...tspc, afterGenerate: () => {} }, true],
    ["5.9.3", { ...tspc, implementation: "./custom.js" }, false],
    ["5.9.3", {}, true],
    ["5.9.3", { compilerInstance: "tsc" }, true],
    ["5.9.3", { compilerInstance: "tsc --skipLibCheck true" }, true],
    ["5.9.3", { compilerInstance: "tsc", afterGenerate: () => {} }, true],
    ["5.9.3", { compilerInstance: "custom-tsc" }, false],
    ["7.0.0", { compilerInstance: "tsc" }, false],
    ["7.0.0", tspc, false],
  ] as const) {
    fs.writeFileSync(path.join(modules, "typescript/package.json"), JSON.stringify({ version }));
    assert.equal(await needsPrivateSdkBuildInfo(fromApp, remote, folder, undefined), expected);
  }
});

test("SDK build info requires matching normalized and real directories", (t) => {
  const workspace = fixture(t);
  const app = workspace.app("catalog", 4501).folder;
  const peer = workspace.app("peer", 4502).folder;
  assert.equal(sdkBuildInfoBypass({ context: app + path.sep }, app), undefined);
  assert.equal(sdkBuildInfoBypass({ context: app }, app + path.sep), undefined);
  assert.equal(sdkBuildInfoBypass({ context: peer }, app), "sdk-context-unverified");
  // Windows resolves ".." before following a junction.
  if (process.platform === "win32") return;
  const nested = path.join(peer, "nested");
  fs.mkdirSync(nested);
  const link = path.join(app, "linked");
  fs.symlinkSync(nested, link, "junction");
  const ambiguous = `${link}${path.sep}..`;
  assert.equal(path.resolve(ambiguous), app);
  assert.equal(sdkBuildInfoBypass({ context: ambiguous }, app), "sdk-context-unverified");
  assert.equal(sdkBuildInfoBypass({ context: app }, ambiguous), "sdk-context-unverified");
});

test("SDK build info detection reads UTF-16 projects and distinguishes unverifiable options", (t) => {
  const { folder } = fixture(t).app("catalog", 4501);
  const remote = { context: folder, tsConfigPath: "./types.json" };
  const config = path.join(folder, remote.tsConfigPath);
  for (const bigEndian of [false, true]) {
    for (const custom of [false, true]) {
      const options = custom ? { tsBuildInfoFile: "custom.tsbuildinfo" } : { incremental: true };
      const bytes = Buffer.from(
        `\uFEFF{/* project */"compilerOptions":${JSON.stringify(options)},}`,
        "utf16le",
      );
      fs.writeFileSync(config, bigEndian ? bytes.swap16() : bytes);
      assert.equal(sdkBuildInfoBypass(remote, folder), custom ? "custom-build-info" : undefined);
    }
  }
  fs.writeFileSync(config, '{"compilerOptions":');
  assert.equal(sdkBuildInfoBypass(remote, folder), "compiler-config-unverified");
});

for (const [command, reason] of [
  ["tsc", "sdk-context-unverified"],
  ["tspc", "custom-build-info"],
  ["tsc --tsBuildInfoFile custom.tsbuildinfo", "custom-build-info"],
  ["tsc @build.args", "compiler-response-file"],
  ['tspc --pretty false "@build flags.rsp"', "compiler-response-file"],
] as const) {
  test(`build info handling keeps the original SDK command and skips ZIP reuse for ${command}`, async (t) => {
    const workspace = fixture(t);
    const app = workspace.app("catalog", 4501);
    const context =
      reason === "sdk-context-unverified" ? workspace.app("peer", 4502).folder : app.folder;
    app.configFile = path.join(app.folder, "rsbuild.config.cjs");
    fs.writeFileSync(
      app.configFile,
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { ".": "./index.ts" },
  dts: { generateTypes: { context: ${JSON.stringify(context)}, compilerInstance: ${JSON.stringify(command)}, tsConfigPath: "./types.json" } }
})] };
`,
    );
    fs.writeFileSync(
      path.join(app.folder, "types.json"),
      command === "tspc"
        ? '\uFEFF{/* SDK project */"compilerOptions":{"tsBuildInfoFile":"custom.tsbuildinfo",},}'
        : "{}",
    );
    installGeneratorFixture(
      app.folder,
      `
if (dtsManagerOptions.remote.compilerInstance !== ${JSON.stringify(command)} ||
    dtsManagerOptions.remote.context !== ${JSON.stringify(context)} ||
    dtsManagerOptions.remote.tsConfigPath !== "./types.json") throw new Error("SDK options changed");
fs.mkdirSync("dist", { recursive: true });
fs.appendFileSync("calls", "emit\\n");
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([80, 75, 3, 4, 1]));
`,
    );
    fs.writeFileSync(
      path.join(app.folder, "node_modules/@module-federation/dts-plugin/package.json"),
      '{"version":"2.9.0"}',
    );
    const states = [...new Set([app.folder, context])].map((dir) =>
      path.join(dir, "node_modules/.cache/mf-types/.tsbuildinfo"),
    );
    const state = JSON.stringify({ fileNames: ["index.ts"], version: "5.9.3" });
    for (const file of states) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, state);
    }
    const calls = path.join(app.folder, "calls");
    const request = {
      appDir: app.folder,
      name: app.name,
      configFile: app.configFile,
      envMode: "development",
      workspaceFingerprint: "same",
    };
    await assert.rejects(
      generateLocalFederatedTypes({ ...request, parallel: true }),
      (error) =>
        error instanceof DiagnosticError &&
        error.details.reason === "parallel-output" &&
        error.details.parallelCheck === reason,
    );
    assert.equal(fs.existsSync(calls), false);
    for (const [cacheBypass, expected] of [
      [undefined, reason],
      ["source-changed", reason],
      ["cache-disabled", "cache-disabled"],
      ["forced-rebuild", "forced-rebuild"],
    ] as const) {
      const archive = await generateLocalFederatedTypes({ ...request, cacheBypass });
      assert.equal(archive.cacheReason, expected);
      assert.equal(archive.current, false);
      assert.equal(archive.inputsFingerprint, null);
      for (const file of states) assert.equal(fs.readFileSync(file, "utf8"), state);
    }
    assert.equal(fs.readFileSync(calls, "utf8"), "emit\n".repeat(4));
  });
}

test("custom build info skips Markdown sources but still requires exposed TypeScript declarations", async (t) => {
  const { folder } = fixture(t).app("catalog", 4501);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    path.join(folder, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { tsBuildInfoFile: "custom.tsbuildinfo" } }),
  );
  installGeneratorFixture(
    folder,
    `
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([Buffer.from([80, 75, 3, 4]), Buffer.from("export {};")]));
`,
  );
  const run = (exposes: unknown) => {
    fs.writeFileSync(
      configFile,
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog", exposes: ${JSON.stringify(exposes)}
})] };
`,
    );
    return generateLocalFederatedTypes({
      appDir: folder,
      name: "catalog",
      configFile,
      envMode: "development",
      workspaceFingerprint: "same",
      cacheBypass: "forced-rebuild",
    });
  };
  const mixed = { ".": "./index.ts", "./docs": "./hello.mdx", "./guide": "./guide.md" };
  assert.equal((await run(mixed)).cacheReason, "forced-rebuild");
  await run(["./hello.mdx", { ".": "./index.ts", "./guide": { import: ["./guide.md"] } }]);
  await assert.rejects(
    run({ ...mixed, "./more.md": { import: ["./more.ts"] } }),
    /missing declaration more\.md\.d\.ts/,
  );
  // The SDK resolves an exposed module before applying its Markdown exclusion.
  fs.writeFileSync(path.join(folder, "hello.mdx.ts"), "export {};");
  await assert.rejects(run(mixed), /missing declaration docs\.d\.ts/);
});

test("custom build info cannot confirm an SDK re-export missing from the ZIP", async (t) => {
  const { folder } = fixture(t).app("catalog", 4501);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    configFile,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { ".": "./src/index.ts" },
  dts: { generateTypes: {
    compilerInstance: "tsc",
    moduleFederationConfig: { name: "catalog", exposes: [{ "./ui/card": "./src/card.ts" }] }
  } }
})] };
`,
  );
  fs.writeFileSync(
    path.join(folder, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { tsBuildInfoFile: "custom.tsbuildinfo" } }),
  );
  const state = path.join(folder, "custom.tsbuildinfo");
  fs.writeFileSync(state, "owned by the project");
  installGeneratorFixture(
    folder,
    `
if (dtsManagerOptions.remote.compilerInstance !== "tsc") throw new Error("SDK command changed");
fs.mkdirSync("dist/@mf-types/out", { recursive: true });
fs.writeFileSync("dist/@mf-types/out/card.d.ts", "export {};");
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([80, 75, 3, 4, fs.existsSync("complete") ? 1 : 0]));
`,
  );
  fs.appendFileSync(
    path.join(path.dirname(folder), "node_modules/adm-zip/index.js"),
    `
module.exports.prototype.extractAllTo = function (dir) {
  fs.mkdirSync(path.join(dir, "ui"));
  fs.writeFileSync(path.join(dir, "ui/card.d.ts"),
    "export * from './../out/card';\\nexport { default } from './../out/card';");
  if (this.content[0]) {
    fs.mkdirSync(path.join(dir, "out"));
    fs.writeFileSync(path.join(dir, "out/card.d.ts"), "export {};");
  }
};
`,
  );
  const input = {
    appDir: folder,
    name: "catalog",
    configFile,
    envMode: "development",
    workspaceFingerprint: "same",
    cacheBypass: "forced-rebuild" as const,
  };
  for (const buildArchiveIndex of [undefined, true] as const) {
    await assert.rejects(
      generateLocalFederatedTypes({ ...input, buildArchiveIndex }),
      (error) =>
        error instanceof DiagnosticError &&
        error.details.reason === "archive-invalid" &&
        error.message.includes("missing declaration out/card.d.ts"),
    );
  }
  fs.writeFileSync(path.join(folder, "complete"), "");
  const result = await generateLocalFederatedTypes(input);
  assert.equal(result.current, false);
  assert.equal(result.cacheReason, "forced-rebuild");
  assert.equal(result.inputsFingerprint, null);
  assert.equal(fs.readFileSync(state, "utf8"), "owned by the project");
});

test("tspc keeps the original command for an unknown SDK without collecting ZIP cache inputs", async (t) => {
  const f = fixture(t);
  const app = f.app("catalog", 4501);
  app.configFile = path.join(app.folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    app.configFile,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog",
  exposes: { ".": "./index.ts" },
  dts: { generateTypes: { compilerInstance: "tspc" } }
})] };
`,
  );
  installGeneratorFixture(
    app.folder,
    `
if (dtsManagerOptions.remote.compilerInstance !== "tspc")
  throw new Error("SDK did not receive the original compiler command");
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([80, 75, 3, 4, 1]));
`,
  );
  const marker = path.join(app.folder, "compiler-input-probe");
  fs.appendFileSync(
    path.join(app.folder, "node_modules/@module-federation/dts-plugin/core.js"),
    `exports.retrieveRemoteConfig = () => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "probe");`,
  );
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  const statuses: RebuildAppStatus[] = [];
  const context = f.context([app], { log, status: (updates) => statuses.push(...updates) });
  for (const useBuildCache of [true, false]) {
    const report = await rebuildAllTypes({ ...context, useBuildCache });
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.rebuilt, [app.name]);
    assert.deepEqual(report.current, []);
    assert.equal(statuses.at(-1)?.cacheDetail, useBuildCache ? "unsupported-compiler" : undefined);
  }
  assert.equal(fs.existsSync(marker), false);
  assert.equal(context.confirmations.generation(app.name)?.local, undefined);
  assert.ok(
    messages.some((line) =>
      /cacheReason=compiler-unverified cacheDetail=unsupported-compiler/.test(line),
    ),
  );
});

test(
  "uncached tspc cleans temporary state and verifies inputs before staged publication",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const f = fixture(t);
    const app = f.app("catalog", 4501);
    const modules = path.join(path.dirname(app.folder), "node_modules");
    const patch = path.join(modules, "ts-patch");
    const launcher = path.join(modules, ".bin");
    const compiler = path.join(patch, "tspc.cjs");
    const typeScript = path.dirname(
      createRequire(import.meta.url).resolve("typescript/package.json"),
    );
    for (const folder of [patch, launcher, path.join(modules, "typescript")])
      fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(patch, "package.json"),
      JSON.stringify({ name: "ts-patch", version: "3.3.0", bin: { tspc: "./tspc.cjs" } }),
    );
    fs.writeFileSync(path.join(modules, "typescript/package.json"), '{"main":"index.cjs"}');
    fs.writeFileSync(path.join(modules, "typescript/index.cjs"), "");
    fs.writeFileSync(
      compiler,
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--showConfig")) {
  const config = JSON.parse(readFileSync(args[args.indexOf("--project") + 1]));
  const original = JSON.parse(readFileSync(config.extends));
  console.log(JSON.stringify({ compilerOptions: original.compilerOptions ?? {} }));
} else {
  const result = spawnSync(process.execPath, [${JSON.stringify(path.join(typeScript, "bin/tsc"))}, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
`,
    );
    fs.chmodSync(compiler, 0o755);
    fs.symlinkSync(compiler, path.join(launcher, "tspc"));
    fs.writeFileSync(path.join(app.folder, "tsconfig.json"), '{"files":["index.ts"]}');
    fs.writeFileSync(
      app.configFile,
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation(${JSON.stringify({
        name: app.name,
        exposes: { ".": "./index.ts" },
        dts: { generateTypes: { compilerInstance: "tspc", deleteTypesFolder: true } },
      })})] };
`,
    );
    const content = path.join(app.folder, "index.ts");
    installGeneratorFixture(
      app.folder,
      `
fs.mkdirSync("dist", { recursive: true });
const buildInfoFlag = " --tsBuildInfoFile ";
const compilerInstance = dtsManagerOptions.remote.compilerInstance;
const buildInfoIndex = compilerInstance.indexOf(buildInfoFlag);
if (buildInfoIndex !== -1) {
  const buildInfo = JSON.parse(compilerInstance.slice(buildInfoIndex + buildInfoFlag.length));
  fs.writeFileSync(buildInfo, "temporary compiler state");
  fs.writeFileSync("dist/build-info-path", buildInfo);
  if (fs.existsSync("hold-direct-compiler"))
    await new Promise(resolve => setTimeout(resolve, 60000));
}
fs.writeFileSync("dist/" + (dtsManagerOptions.remote.typesFolder ?? "@mf-types") + ".zip", Buffer.concat([
  Buffer.from([0x50, 0x4b, 3, 4]), fs.readFileSync(${JSON.stringify(content)})
]));
if (fs.existsSync("change-transformer-dependency")) {
  fs.writeFileSync("../node_modules/typescript-transform-paths/node_modules/minimatch/node_modules/fixture-glob/dist/index.cjs", "module.exports = 4;");
}
if (fs.existsSync("shadow-transformer-dependency")) {
  const shadow = "../node_modules/typescript-transform-paths/dist/node_modules/minimatch";
  fs.mkdirSync(shadow, { recursive: true });
  fs.writeFileSync(shadow + "/package.json", '{"name":"minimatch","main":"index.cjs"}');
  fs.writeFileSync(shadow + "/index.cjs", "module.exports = 5;");
}
`,
    );
    const cjs = app.configFile.replace(/\.ts$/, ".cjs");
    fs.renameSync(app.configFile, cjs);
    app.configFile = cjs;
    const transformer = path.join(modules, "typescript-transform-paths");
    const matcher = path.join(transformer, "node_modules", "minimatch");
    const nested = path.join(matcher, "node_modules", "fixture-glob");
    for (const [folder, name, dependencies] of [
      [transformer, "typescript-transform-paths", { minimatch: "1.0.0" }],
      [matcher, "minimatch", { "fixture-glob": "1.0.0" }],
      [nested, "fixture-glob", {}],
    ] as const) {
      fs.mkdirSync(path.join(folder, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(folder, "package.json"),
        JSON.stringify({ name, version: "3.5.6", main: "./dist/index.cjs", dependencies }),
      );
      fs.writeFileSync(path.join(folder, "dist/index.cjs"), "module.exports = 1;");
    }
    const config = path.join(app.folder, "tsconfig.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        files: ["index.ts"],
        compilerOptions: {
          plugins: [{ transform: "typescript-transform-paths" }],
          incremental: true,
        },
      }),
    );
    const context = f.context([app]);
    const first = await rebuildAllTypes(context);
    assert.deepEqual(first.failed, []);
    assert.deepEqual(first.rebuilt, [app.name]);
    assert.equal(context.confirmations.generation(app.name)?.local, undefined);
    const buildInfoPath = path.join(app.folder, "dist/build-info-path");
    assert.equal(fs.existsSync(fs.readFileSync(buildInfoPath, "utf8")), false);
    fs.unlinkSync(buildInfoPath);

    const holdDirect = path.join(app.folder, "hold-direct-compiler");
    fs.writeFileSync(holdDirect, "");
    const cancellation = new AbortController();
    const direct = generateLocalFederatedTypes(
      {
        appDir: app.folder,
        name: app.name,
        configFile: app.configFile,
        envMode: "development",
        workspaceFingerprint: "cancel-direct-compiler",
      },
      undefined,
      undefined,
      cancellation.signal,
    );
    const cancelled = assert.rejects(direct, { name: "AbortError" });
    try {
      for (let i = 0; i < 250 && !fs.existsSync(buildInfoPath); i++) await delay(20);
      assert.ok(fs.existsSync(buildInfoPath));
      const buildInfo = fs.readFileSync(buildInfoPath, "utf8");
      assert.ok(fs.existsSync(buildInfo));
      cancellation.abort();
      await cancelled;
      assert.equal(fs.existsSync(path.dirname(buildInfo)), false);
    } finally {
      cancellation.abort();
      await cancelled;
      fs.rmSync(holdDirect, { force: true });
      fs.rmSync(buildInfoPath, { force: true });
    }

    if (!canInspectExistingOutputMetadata()) return;
    fs.appendFileSync(
      path.join(app.folder, "node_modules/@module-federation/dts-plugin/core.js"),
      `
exports.retrieveTypesAssetsInfo = options => {
  const base = path.join(options.context, "dist", options.typesFolder ?? "@mf-types");
  return { zipTypesPath: base + ".zip", apiTypesPath: base + ".d.ts" };
};
`,
    );
    const staged = await rebuildAllTypes(context);
    assert.deepEqual(staged.failed, []);
    assert.deepEqual(staged.rebuilt, [app.name]);
    assert.equal(context.confirmations.generation(app.name)?.local, undefined);
    const zip = path.join(app.folder, "dist/@mf-types.zip");
    const previousZip = fs.readFileSync(zip);
    fs.writeFileSync(path.join(app.folder, "index.ts"), "export type New = string;");
    for (const [flag, error] of [
      ["change-transformer-dependency", /Compiler inputs changed during type generation/],
      [
        "shadow-transformer-dependency",
        /Compiler runtime resolution changed during type generation/,
      ],
    ] as const) {
      const marker = path.join(app.folder, flag);
      fs.writeFileSync(marker, "");
      await assert.rejects(
        generateFederatedTypes({
          appDir: app.folder,
          name: app.name,
          configFile: app.configFile,
          envMode: "development",
          port: app.port,
          manifestPath: "mf-manifest.json",
        }),
        error,
      );
      assert.deepEqual(fs.readFileSync(zip), previousZip);
      fs.unlinkSync(marker);
    }
  },
);

test("compiler input batches preserve the serial SHA-256 framing and reject unreadable files", async (t) => {
  const { folder } = fixture(t).app("catalog", 4501);
  const files = ["z", "a", "m", "b", "q"].map((name) => path.join(folder, name));
  const expected = createHash("sha256").update(JSON.stringify(["workspace", "config"]));
  for (const file of files) {
    const bytes = Buffer.from(path.basename(file).repeat(256));
    fs.writeFileSync(file, bytes);
    expected.update(JSON.stringify(file)).update(createHash("sha256").update(bytes).digest());
  }
  const fingerprint = () => compilerInputsFingerprint("workspace", { config: "config", files });
  assert.equal(await fingerprint(), expected.digest("hex"));
  fs.unlinkSync(files[1]);
  await assert.rejects(fingerprint(), { code: "ENOENT" });
});

test("tspc subprocess diagnostics distinguish timeout, output limits and exit code", async () => {
  const run = promisify(childProcess.execFile);
  const cases = [
    ["setInterval(() => {}, 1_000)", { timeout: 100 }, { kind: "timeout" }],
    [
      "process.stdout.write('private-stdout'.repeat(256))",
      { maxBuffer: 1024 },
      { kind: "output-limit" },
    ],
    [
      "process.stderr.write('private-stderr'.repeat(256))",
      { maxBuffer: 1024 },
      { kind: "output-limit" },
    ],
    ["process.exit(23)", {}, { kind: "exit-code", exitCode: 23 }],
  ] as const;
  await Promise.all(
    cases.map(([script, options, expected]) =>
      assert.rejects(
        run(process.execPath, ["-e", script, "--", "private-argument"], options),
        (error: unknown) => {
          assert.deepEqual(tspcApiProcessFailure(error), expected);
          return true;
        },
      ),
    ),
  );
});

test(
  "parallel tspc builds isolate writes and retry unverifiable configurations exclusively",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const f = fixture(t);
    const first = f.app("first", 4501);
    const second = f.app("second", 4502);
    const root = path.dirname(first.folder);
    const modules = path.join(root, "node_modules");
    const patch = path.join(modules, "ts-patch");
    const transformer = path.join(modules, "typescript-transform-paths");
    const typeScript = path.join(modules, "typescript");
    const compiler = path.join(patch, "tspc.cjs");
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "types-fixture", private: true, workspaces: ["first", "second"] }),
    );
    for (const dir of [
      patch,
      path.join(typeScript, "lib"),
      path.join(modules, ".bin"),
      path.join(transformer, "dist"),
    ])
      fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(patch, "package.json"),
      '{"name":"ts-patch","version":"3.3.0","bin":{"tspc":"./tspc.cjs"}}',
    );
    fs.writeFileSync(
      path.join(transformer, "package.json"),
      '{"name":"typescript-transform-paths","version":"3.5.6","main":"dist/index.js"}',
    );
    fs.writeFileSync(path.join(transformer, "dist/index.js"), "");
    fs.writeFileSync(
      path.join(typeScript, "package.json"),
      '{"main":"lib/typescript.js","version":"5.9.3"}',
    );
    const readPlugins = path.join(patch, "read-plugins.cjs");
    fs.writeFileSync(
      readPlugins,
      `const fs = require('node:fs');
module.exports = function plugins(config) {
  if (config.compilerOptions?.plugins !== undefined) return config.compilerOptions.plugins;
  if (config.extends) return plugins(JSON.parse(fs.readFileSync(config.extends)));
  if (process.env.FIXTURE_PLUGIN_BASE) return JSON.parse(fs.readFileSync(process.env.FIXTURE_PLUGIN_BASE));
};`,
    );
    fs.writeFileSync(
      path.join(typeScript, "lib/typescript.js"),
      `const fs = require('node:fs');
exports.version = '5.9.3';
exports.sys = { getCurrentDirectory: process.cwd };
exports.getParsedCommandLineOfConfigFile = (file) => {
  fs.writeFileSync('config-api-ran', '');
  const config = JSON.parse(fs.readFileSync(file));
  const options = { ...config.compilerOptions, plugins: require(${JSON.stringify(readPlugins)})(config) };
  if (process.env.FIXTURE_API_OUTPUT === 'config-change' && process.argv[1] === __filename) options.strict = true;
  return { options, errors: fs.existsSync('fail-config-api') ? [{}] : [] };
};
if (process.env.FIXTURE_API_OUTPUT) {
  exports.JSDocParsingMode = { ParseForTypeErrors: 0 };
  exports.createIncrementalCompilerHost = () => ({});
  exports.createProgram = () => {
    if (process.env.FIXTURE_API_OUTPUT === 'process-exit') {
      fs.writeSync(1, 'private-api-stdout');
      fs.writeSync(2, 'private-api-stderr');
      process.exit(23);
    }
    fs.writeSync(1, process.env.FIXTURE_API_OUTPUT);
    process.exit(0);
  };
}`,
    );
    fs.writeFileSync(path.join(typeScript, "lib/_tsc.js"), "/* fixture compiler */");
    fs.writeFileSync(
      compiler,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  if (process.env.FIXTURE_TSPC_VERSION === 'exit') {
    fs.writeSync(1, 'private-warm-up-stdout');
    fs.writeSync(2, 'private-warm-up-stderr');
    process.exit(17);
  }
  if (process.env.FIXTURE_TSPC_VERSION === 'output-limit') {
    fs.writeSync(2, 'private-warm-up-overflow'.repeat(1024));
    process.exit(0);
  }
  console.log(process.env.FIXTURE_TSPC_VERSION ?? 'Version 5.9.3');
  process.exit(0);
}
const config = JSON.parse(fs.readFileSync(args[args.indexOf('--project') + 1]));
if (args.includes('--listFilesOnly')) {
  if (process.env.FIXTURE_PLUGIN_BASE) {
    const base = process.env.FIXTURE_PLUGIN_BASE;
    fs.writeFileSync(base, JSON.stringify([{ transform: './changed.cjs', transformProgram: true }]));
    const plugins = config.compilerOptions.plugins ?? JSON.parse(fs.readFileSync(base));
    fs.writeFileSync('plugins-seen-by-list', JSON.stringify(plugins));
  }
  if (process.env.TSP_CACHE_DIR) {
    const path = require('node:path');
    const original = fs.readFileSync(require.resolve('typescript/lib/_tsc.js'));
    const originalHash = require('node:crypto').createHash('md5').update(original).digest('hex');
    const dir = path.join(process.env.TSP_CACHE_DIR, originalHash);
    const cached = path.join(dir, 'patched.tsc.js');
    if (!fs.existsSync(cached)) {
      const header = { tsVersion: '5.9.3', tspVersion: '3.3.0', moduleName: 'tsc.js', originalHash };
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(cached, '/// tsp-module:\\n/// ' + JSON.stringify(header) + '\\n/// :tsp-module\\n');
    }
  }
  fs.appendFileSync('compiler-list-ran', 'x');
  if (config.compilerOptions.generateTrace) fs.writeFileSync('trace-probed', '');
  console.log(config.files.join('\\n'));
  if (fs.existsSync('extra-ts-input')) console.log(fs.readFileSync('extra-ts-input', 'utf8'));
} else {
  fs.writeFileSync('config-cli-ran', '');
  config.compilerOptions.plugins = require(${JSON.stringify(readPlugins)})(config);
  console.log(JSON.stringify(config));
}
`,
      { mode: 0o755 },
    );
    fs.symlinkSync(compiler, path.join(modules, ".bin/tspc"));
    fs.writeFileSync(
      path.join(modules, ".bin/sh"),
      `#!/bin/sh\ntouch ${JSON.stringify(path.join(root, "shadow-shell-ran"))}\nexec /bin/sh "$@"\n`,
      { mode: 0o755 },
    );
    for (const [app, peer] of [
      [first, second],
      [second, first],
    ]) {
      fs.writeFileSync(path.join(app.folder, "package.json"), JSON.stringify({ name: app.name }));
      app.configFile = path.join(app.folder, "rsbuild.config.cjs");
      fs.writeFileSync(
        app.configFile,
        `const { pluginModuleFederation } = require('@module-federation/rsbuild-plugin');
module.exports = { plugins: [pluginModuleFederation({ name: '${app.name}', exposes: { '.': './index.ts' },
  dts: { cwd: process.env.FIXTURE_DTS_CWD, generateTypes: { compilerInstance: process.env.FIXTURE_COMPILER ?? 'tspc', outputDir: 'dist', typesFolder: '@mf-types', generateAPITypes: !process.env.FIXTURE_STAGED,
    ...(process.env.FIXTURE_STAGED ? { deleteTypesFolder: true, abortOnError: true } : {}),
    ...(process.env.FIXTURE_SDK_CONTEXT ? { context: process.env.FIXTURE_SDK_CONTEXT } : {}),
    ...(process.env.FIXTURE_SDK_CWD ? { moduleFederationConfig: { exposes: { '.': './index.ts' }, dts: { cwd: process.env.FIXTURE_SDK_CWD } } } : {}) } } })] };`,
      );
      const config = path.join(app.folder, "tsconfig.json");
      fs.writeFileSync(
        config,
        JSON.stringify({
          compilerOptions: {
            types: ["node", "@repo/config/rstest/types"],
            plugins: [{ transform: "typescript-transform-paths", afterDeclarations: true }],
          },
        }),
      );
      installGeneratorFixture(
        app.folder,
        `
const path = require('node:path');
const assert = require('node:assert/strict');
const dir = process.env.MF_DASHBOARD_GENERATION_REGISTRY;
const tmp = require('node:os').tmpdir();
const parallel = dir === tmp;
fs.writeFileSync('generation-mode', parallel ? 'parallel' : 'exclusive');
if (parallel) {
  const cache = process.env.TSP_CACHE_DIR;
  if (process.env.FIXTURE_TSPC_VERSION) {
    assert.equal(path.dirname(cache), tmp);
    assert.match(path.basename(cache), /^ts-patch-cold-/);
  } else {
    assert.equal(cache, path.join(tmp, 'ts-patch'));
  }
  assert.equal(process.env.npm_config_script_shell, '/bin/sh');
  const command = dtsManagerOptions.remote.compilerInstance;
  if (process.env.FIXTURE_STAGED) {
    assert.equal(command, 'tspc');
  } else {
    const prefix = 'tspc --tsBuildInfoFile ';
    assert.ok(command.startsWith(prefix));
    const info = JSON.parse(command.slice(prefix.length));
    assert.equal(path.dirname(path.dirname(info)), tmp);
    assert.equal(fs.existsSync(info), false);
    fs.writeFileSync(info, 'private compiler state');
  }
  const projectTypes = JSON.parse(fs.readFileSync('tsconfig.json')).compilerOptions?.types;
  if (projectTypes) assert.deepEqual(JSON.parse(fs.readFileSync(dtsManagerOptions.remote.tsConfigPath)).compilerOptions.types, projectTypes);
  if (process.env.FIXTURE_PLUGIN_BASE) {
    const project = require('./core').retrieveRemoteConfig(dtsManagerOptions.remote).tsConfig;
    const file = path.resolve('node_modules/.federation/tsconfig.0123456789abcdef0123456789abcdef.json');
    fs.writeFileSync(file, JSON.stringify(project));
    fs.writeFileSync('plugins-seen-by-emit', JSON.stringify(require(${JSON.stringify(readPlugins)})(JSON.parse(fs.readFileSync(file)))));
    throw new Error('fixture stopped after SDK emit #TYPE-001\\nargs: ' + JSON.stringify({ cmd: 'tspc --project ' + JSON.stringify(file) }));
  }
  fs.writeFileSync(path.join(tmp, 'tstp~0.tmp'), '${app.name}', { flag: 'wx' });
  if (!fs.existsSync('generation-temp')) {
    fs.writeFileSync('generation-temp', tmp);
    const deadline = Date.now() + 5000;
    const peer = ${JSON.stringify(path.join(peer.folder, "generation-temp"))};
    while (!fs.existsSync(peer) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.notEqual(fs.readFileSync(peer, 'utf8'), tmp);
  }
}
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/@mf-types.zip', Buffer.from([80,75,3,4,65]));`,
      );
      fs.rmSync(path.join(app.folder, "node_modules/typescript"), { recursive: true });
      fs.writeFileSync(
        path.join(app.folder, "node_modules/@module-federation/dts-plugin/package.json"),
        '{"version":"2.9.0"}',
      );
      fs.appendFileSync(
        path.join(app.folder, "node_modules/@module-federation/dts-plugin/core.js"),
        `
const fs = require('node:fs');
const readConfig = exports.retrieveRemoteConfig;
exports.retrieveRemoteConfig = options => {
  fs.appendFileSync(path.join(options.context, 'sdk-config-reads'), 'read\\n');
  const config = readConfig(options);
  config.tsConfig.extends = options.tsConfigPath ?? config.tsConfig.extends;
  config.tsConfig.compilerOptions = {
    incremental: true,
    tsBuildInfoFile: path.join(options.context, 'node_modules/.cache/mf-types/.tsbuildinfo'),
    ...JSON.parse(fs.readFileSync(config.tsConfig.extends)).compilerOptions,
    rootDir: options.context,
    outDir: path.join(options.context, 'dist/@mf-types/compiled-types'),
  };
  return { ...config, remoteOptions: { ...options, deleteTypesFolder: options.deleteTypesFolder === true } };
};
exports.retrieveMfTypesPath = (_config, options) => path.join(options.context, 'dist/@mf-types');
exports.retrieveTypesZipPath = typesPath => typesPath + '.zip';
exports.retrieveOriginalOutDir = (_config, options) => path.join(options.context, 'dist');
exports.retrieveTypesAssetsInfo = options => {
  fs.writeFileSync('sdk-assets-ran', '');
  if (options.typesFolder.startsWith('.mf-stage-')) fs.writeFileSync('staged-assets-ran', '');
  const base = path.join(options.context, 'dist', options.typesFolder);
  return { zipTypesPath: base + '.zip', apiTypesPath: base + '.d.ts' };
};`,
      );
    }
    const result = await rebuildAllTypes(f.context([first, second], { buildConcurrency: 2 }));
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.rebuilt.sort(), [first.name, second.name]);
    assert.equal(fs.existsSync(path.join(root, "shadow-shell-ran")), false);
    for (const app of [first, second]) {
      assert.equal(fs.readFileSync(path.join(app.folder, "generation-mode"), "utf8"), "parallel");
      assert.equal(fs.existsSync(path.join(app.folder, "config-api-ran")), true);
      assert.equal(fs.existsSync(path.join(app.folder, "config-cli-ran")), false);
      assert.equal(fs.existsSync(path.join(app.folder, "sdk-assets-ran")), false);
      assert.equal(
        fs.readFileSync(path.join(app.folder, "sdk-config-reads"), "utf8"),
        "read\nread\n",
      );
      assert.equal(
        fs.existsSync(fs.readFileSync(path.join(app.folder, "generation-temp"), "utf8")),
        false,
      );
    }

    const serialApps = [first, second].map((app) => ({ ...app, compilerInstance: "tspc" }));
    const serialMessages: string[] = [];
    const serialLog = createLogger({
      enabled: () => true,
      write: (_level, line) => serialMessages.push(line),
    });
    const serial = f.context(serialApps, { buildConcurrency: 1, log: serialLog });
    assert.deepEqual((await rebuildAllTypes(serial)).failed, []);
    assert.ok(!serialMessages.some((line) => line.startsWith("types.rebuild.tspc-cache.batch ")));
    serialMessages.length = 0;
    const seeded = await rebuildAllTypes({ ...serial, experimentalTsPatchCache: true });
    assert.deepEqual(seeded.failed, []);
    const spans = serialMessages.flatMap((line) => {
      const match = line.match(
        /^types\.rebuild\.input-timing app=second phase=(\w+) step=([\w-]+) startMs=(\d+) endMs=(\d+) durationMs=(\d+)/,
      );
      if (!match) return [];
      const [, phase, operation, start, end, duration] = match;
      assert.equal(Number(end) - Number(start), Number(duration));
      return [
        { phase, operation, start: Number(start), end: Number(end), duration: Number(duration) },
      ];
    });
    const writeCheck = spans.find((span) => span.operation === "verify-write-paths");
    const list = spans.find((span) => span.operation === "--listFilesOnly");
    assert.ok(writeCheck && list && writeCheck.start <= list.start && list.end <= writeCheck.end);
    const runtime = spans.find((span) => span.operation === "resolve-ts-patch");
    const npx = spans.find((span) => span.operation === "npx-path");
    assert.ok(runtime && npx && runtime.start <= npx.start && npx.end <= runtime.end);
    const sdkConfig = spans.find((span) => span.operation === "sdk-config");
    assert.ok(sdkConfig && runtime.end <= sdkConfig.start);
    const appTiming = serialMessages.find((line) =>
      line.startsWith("types.rebuild.all.app app=second "),
    );
    assert.equal(
      Number(appTiming?.match(/\binputsMs=(\d+)/)?.[1]),
      spans.filter((span) => span.phase === "inputsMs").reduce((ms, span) => ms + span.duration, 0),
    );
    assert.equal(Number(appTiming?.match(/\binputRuntimeMs=(\d+)/)?.[1]), runtime.duration);
    const stored = serialMessages.find((line) => line.includes("app=first action=stored "));
    const key = stored?.match(/cacheKey=([a-f0-9]+)/)?.[1];
    assert.ok(key);
    assert.ok(
      serialMessages.some((line) => line.includes(`app=second action=hit cacheKey=${key}`)),
    );
    serialMessages.length = 0;
    const firstConfig = path.join(first.folder, "tsconfig.json");
    const supportedConfig = fs.readFileSync(firstConfig, "utf8");
    const fromApp = createRequire(first.configFile);
    const remoteOptions = {
      context: first.folder,
      moduleFederationConfig: { exposes: { ".": "./index.ts" } },
      tsConfigPath: firstConfig,
      compilerInstance: "tspc",
    };
    const compilerContext = await parallelCompilerContext(
      fromApp,
      remoteOptions,
      first.folder,
      undefined,
    );
    for (const [source, expected] of [
      [supportedConfig, ["retained-types-config"]],
      [
        '{"compilerOptions":{"incremental":false}}',
        ["retained-types-config", "retained-types-sdk"],
      ],
      [
        '{"compilerOptions":{"tsBuildInfoFile":"custom.tsbuildinfo"}}',
        ["retained-types-config", "retained-types-sdk"],
      ],
      ["{/* JSONC */}", ["retained-types-config", "retained-types-sdk"]],
    ] as const) {
      fs.writeFileSync(firstConfig, source);
      const operations: string[] = [];
      const retained = await sdkRetainsTypes(
        fromApp,
        remoteOptions,
        compilerContext,
        async (phase, work, operation) => {
          operations.push(operation ?? phase);
          return work();
        },
      );
      assert.deepEqual(operations, expected);
      if (source === supportedConfig) assert.equal(retained, true);
    }
    fs.writeFileSync(firstConfig, supportedConfig);
    fs.writeFileSync(
      firstConfig,
      '{"compilerOptions":{"plugins":[{"transform":"./unknown.cjs"}]}}',
    );
    let serialCached;
    try {
      serialCached = await rebuildAllTypes({ ...serial, experimentalTsPatchCache: true });
    } finally {
      fs.writeFileSync(firstConfig, supportedConfig);
    }
    assert.deepEqual(serialCached.failed, []);
    assert.deepEqual(serialCached.rebuilt, [first.name, second.name]);
    assert.ok(serialMessages.some((line) => line.includes("app=first mode=exclusive-retry")));
    assert.ok(serialMessages.some((line) => line.includes("app=second mode=isolated-serial")));
    assert.equal(fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"), "exclusive");
    assert.equal(fs.readFileSync(path.join(second.folder, "generation-mode"), "utf8"), "parallel");

    const exclusiveInput = {
      appDir: first.folder,
      name: first.name,
      configFile: first.configFile,
      envMode: "development",
      workspaceFingerprint: "exclusive-slot",
      parallel: true,
      exclusiveSlot: true as const,
    };
    await generateLocalFederatedTypes({ ...exclusiveInput, cacheBypass: "cache-disabled" });
    assert.equal(fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"), "exclusive");
    // The slot is still exclusive, but the SDK must see private compiler state
    // when the worker checks whether a ZIP can be reused.
    await generateLocalFederatedTypes(exclusiveInput);
    assert.equal(fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"), "parallel");
    const listMarker = path.join(first.folder, "compiler-list-ran");
    const beforeRejectedProbe = fs.readFileSync(listMarker, "utf8");
    fs.writeFileSync(
      firstConfig,
      '{"compilerOptions":{"plugins":[{"transform":"./unknown.cjs"}]}}',
    );
    try {
      await assert.rejects(
        generateLocalFederatedTypes(exclusiveInput),
        (error: unknown) =>
          error instanceof DiagnosticError &&
          error.details.reason === "parallel-output" &&
          error.details.parallelCheck === "compiler-transformers-unverified",
      );
      assert.equal(fs.readFileSync(listMarker, "utf8"), beforeRejectedProbe);
    } finally {
      fs.writeFileSync(firstConfig, supportedConfig);
    }
    const sdkReadsBeforeContextOverride = fs.readFileSync(
      path.join(first.folder, "sdk-config-reads"),
      "utf8",
    );
    const linked = path.join(first.folder, "linked");
    const nested = path.join(second.folder, "nested");
    fs.mkdirSync(nested);
    fs.symlinkSync(nested, linked, "dir");
    const contextOverrides: Record<string, string>[] = [
      { FIXTURE_SDK_CONTEXT: second.folder },
      { FIXTURE_SDK_CONTEXT: `${linked}${path.sep}..`, FIXTURE_DTS_CWD: first.folder },
      { FIXTURE_SDK_CWD: second.folder },
      { FIXTURE_SDK_CWD: `${linked}${path.sep}..` },
      { FIXTURE_SDK_CWD: second.folder, FIXTURE_COMPILER: "tsc" },
    ];
    for (const env of contextOverrides) {
      await assert.rejects(
        generateLocalFederatedTypes({ ...exclusiveInput, env }),
        (error: unknown) =>
          error instanceof DiagnosticError && error.details.reason === "parallel-output",
      );
    }
    assert.equal(
      fs.readFileSync(path.join(first.folder, "sdk-config-reads"), "utf8"),
      sdkReadsBeforeContextOverride,
    );

    const localTs = path.join(first.folder, "node_modules/typescript");
    fs.cpSync(typeScript, localTs, { recursive: true });
    const cliCalls = fs.readFileSync(path.join(first.folder, "compiler-list-ran"), "utf8");
    try {
      for (const exclusiveSlot of [true, undefined] as const) {
        await assert.rejects(
          generateLocalFederatedTypes({ ...exclusiveInput, exclusiveSlot }),
          (error: unknown) =>
            error instanceof DiagnosticError && error.details.reason === "parallel-output",
        );
      }
      assert.equal(fs.readFileSync(path.join(first.folder, "compiler-list-ran"), "utf8"), cliCalls);
      assert.equal(
        fs.readFileSync(path.join(first.folder, "sdk-config-reads"), "utf8"),
        sdkReadsBeforeContextOverride,
      );
    } finally {
      fs.rmSync(localTs, { recursive: true });
    }

    const ts7Context = path.join(first.folder, "ts7");
    const ts7Package = createRequire(import.meta.url).resolve("typescript/package.json");
    assert.match(JSON.parse(fs.readFileSync(ts7Package, "utf8")).version, /^7\./);
    fs.mkdirSync(path.join(ts7Context, "node_modules"), { recursive: true });
    fs.symlinkSync(
      path.dirname(ts7Package),
      path.join(ts7Context, "node_modules/typescript"),
      "dir",
    );
    const ts7Input = {
      ...exclusiveInput,
      exclusiveSlot: undefined,
      cacheBypass: "cache-disabled" as const,
    };
    for (const compiler of ["tspc", "tsc", "tsc --pretty false"]) {
      await assert.rejects(
        generateLocalFederatedTypes({
          ...ts7Input,
          env: { FIXTURE_DTS_CWD: ts7Context, FIXTURE_COMPILER: compiler },
        }),
        (error: unknown) =>
          error instanceof DiagnosticError && error.details.reason === "parallel-output",
      );
    }
    assert.equal(
      fs.readFileSync(path.join(first.folder, "sdk-config-reads"), "utf8"),
      sdkReadsBeforeContextOverride,
    );
    await generateLocalFederatedTypes({
      ...ts7Input,
      parallel: false,
      env: { FIXTURE_DTS_CWD: ts7Context, FIXTURE_COMPILER: "tsc" },
    });
    assert.equal(fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"), "exclusive");

    const sdkReadsFile = path.join(first.folder, "sdk-config-reads");
    const readsBeforePatch = fs.readFileSync(sdkReadsFile, "utf8");
    for (const entry of ["lib/typescript.js", "lib/_tsc.js"]) {
      const file = path.join(typeScript, entry);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const original = fs.readFileSync(file, { encoding: "utf8", flag: "a+" });
      fs.writeFileSync(file, `/// tsp-module:\n${original}`);
      try {
        for (const compiler of ["tspc", "tsc"]) {
          await assert.rejects(
            generateLocalFederatedTypes({
              ...exclusiveInput,
              env: { FIXTURE_COMPILER: compiler },
            }),
            (error: unknown) =>
              error instanceof DiagnosticError && error.details.reason === "parallel-output",
          );
        }
        assert.equal(fs.readFileSync(sdkReadsFile, "utf8"), readsBeforePatch);
      } finally {
        fs.writeFileSync(file, original);
      }
    }

    const stagedConfig = path.join(first.folder, "tsconfig.json");
    const originalConfig = fs.readFileSync(stagedConfig, "utf8");
    const compilerCalls = path.join(first.folder, "compiler-list-ran");
    const listsBeforeStage = fs.readFileSync(compilerCalls, "utf8");
    fs.writeFileSync(
      stagedConfig,
      '{"compilerOptions":{"plugins":[{"transform":"./program.cjs","transformProgram":true}]}}',
    );
    try {
      await assert.rejects(
        generateLocalFederatedTypes({
          ...exclusiveInput,
          exclusiveSlot: undefined,
          env: { FIXTURE_STAGED: "1" },
        }),
        (error: unknown) =>
          error instanceof DiagnosticError && error.details.reason === "parallel-output",
      );
      assert.equal(fs.existsSync(path.join(first.folder, "staged-assets-ran")), true);
      assert.equal(fs.readFileSync(compilerCalls, "utf8"), listsBeforeStage);
    } finally {
      fs.writeFileSync(stagedConfig, originalConfig);
    }

    const base = path.join(first.folder, "plugin-base.json");
    const observed = path.join(first.folder, "plugins-seen-by-list");
    const emitted = path.join(first.folder, "plugins-seen-by-emit");
    fs.writeFileSync(stagedConfig, "{}");
    try {
      for (const [mode, plugins] of [
        ["retained", []],
        ["staged", [{ transform: "typescript-transform-paths", afterDeclarations: true }]],
      ] as const) {
        fs.writeFileSync(base, JSON.stringify(plugins));
        fs.rmSync(observed, { force: true });
        fs.rmSync(emitted, { force: true });
        await assert.rejects(
          generateLocalFederatedTypes({
            ...exclusiveInput,
            exclusiveSlot: undefined,
            env: { FIXTURE_PLUGIN_BASE: base, ...(mode === "staged" && { FIXTURE_STAGED: "1" }) },
          }),
          /fixture stopped after SDK emit/,
        );
        assert.deepEqual(JSON.parse(fs.readFileSync(observed, "utf8")), plugins);
        assert.deepEqual(JSON.parse(fs.readFileSync(emitted, "utf8")), plugins);
        const replay = JSON.parse(
          fs.readFileSync(
            path.join(
              first.folder,
              "node_modules/.federation/tsconfig.0123456789abcdef0123456789abcdef.json",
            ),
            "utf8",
          ),
        );
        assert.equal(replay.extends, stagedConfig);
        assert.deepEqual(replay.compilerOptions.plugins, plugins);
        assert.equal(JSON.parse(fs.readFileSync(base, "utf8"))[0].transform, "./changed.cjs");
      }
    } finally {
      fs.writeFileSync(stagedConfig, originalConfig);
    }

    const sharedApi = path.join(root, "shared.d.ts");
    const linkedApi = path.join(first.folder, "dist/@mf-types.d.ts");
    fs.writeFileSync(sharedApi, "export {};");
    fs.linkSync(sharedApi, linkedApi);
    await assert.rejects(
      generateLocalFederatedTypes({
        appDir: first.folder,
        name: first.name,
        configFile: first.configFile,
        envMode: "development",
        workspaceFingerprint: "linked-api",
        parallel: true,
      }),
      (error: unknown) =>
        error instanceof DiagnosticError && error.details.reason === "parallel-output",
    );
    fs.unlinkSync(linkedApi);

    const shared = path.join(root, "external.D.ts");
    fs.writeFileSync(shared, "export type Shared = string;");
    fs.writeFileSync(path.join(second.folder, "extra-ts-input"), shared);
    const generationMode = path.join(second.folder, "generation-mode");
    fs.unlinkSync(generationMode);
    await assert.rejects(
      generateLocalFederatedTypes({
        appDir: second.folder,
        name: second.name,
        configFile: second.configFile,
        envMode: "development",
        workspaceFingerprint: "outside-root",
        parallel: true,
        cacheBypass: "cache-disabled",
      }),
      (error: unknown) =>
        error instanceof DiagnosticError &&
        error.details.reason === "parallel-output" &&
        error.details.parallelCheck === "compiler-graph-outside-root-dir",
    );
    assert.equal(fs.existsSync(generationMode), false);
    fs.writeFileSync(
      path.join(first.folder, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { generateTrace: path.join(root, "trace") } }),
    );
    const unsafePaths = await rebuildAllTypes(f.context([first, second], { buildConcurrency: 2 }));
    assert.deepEqual(unsafePaths.failed, []);
    assert.deepEqual(unsafePaths.rebuilt.sort(), [first.name, second.name]);
    for (const app of [first, second])
      assert.equal(fs.readFileSync(path.join(app.folder, "generation-mode"), "utf8"), "exclusive");
    assert.equal(fs.existsSync(path.join(first.folder, "trace-probed")), false);
    fs.unlinkSync(path.join(second.folder, "extra-ts-input"));

    fs.writeFileSync(
      path.join(first.folder, "tsconfig.json"),
      '{"compilerOptions":{"plugins":[{"transform":"./unknown-transform.cjs"}]}}',
    );
    fs.writeFileSync(path.join(second.folder, "fail-config-api"), "");
    fs.writeFileSync(
      path.join(second.folder, "node_modules/@module-federation/dts-plugin/package.json"),
      '{"version":"2.10.0"}',
    );
    const messages: string[] = [];
    const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
    const fallback = await rebuildAllTypes(
      f.context([first, second], { buildConcurrency: 2, experimentalTspcApi: true, log }),
    );
    assert.deepEqual(fallback.failed, []);
    assert.deepEqual(fallback.rebuilt.sort(), [first.name, second.name]);
    assert.ok(
      messages.some((line) =>
        line.includes(
          "types.rebuild.all.exclusive app=first reason=parallel-output check=compiler-transformers-unverified",
        ),
      ),
    );
    assert.ok(
      messages.some((line) =>
        line.includes(
          "types.rebuild.all.exclusive app=second reason=parallel-output check=sdk-emit-config-unsupported",
        ),
      ),
    );
    assert.ok(
      messages.some((line) =>
        line.includes("types.rebuild.all.generation.started app=first mode=exclusive-retry"),
      ),
    );
    assert.ok(
      messages.some((line) =>
        /types\.rebuild\.all\.generation\.finished app=second mode=exclusive-retry .*succeeded=true/.test(
          line,
        ),
      ),
    );
    assert.ok(
      messages.some((line) => /app=second status=rebuilt .*inputSdkConfigMs=\d+/.test(line)),
    );
    assert.equal(fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"), "exclusive");
    assert.equal(fs.readFileSync(path.join(second.folder, "generation-mode"), "utf8"), "exclusive");
    assert.equal(fs.existsSync(path.join(second.folder, "config-cli-ran")), true);
    fs.writeFileSync(
      path.join(second.folder, "node_modules/@module-federation/dts-plugin/package.json"),
      '{"version":"2.9.0"}',
    );
    fs.appendFileSync(
      path.join(second.folder, "node_modules/@module-federation/dts-plugin/core.js"),
      "\ndelete exports.retrieveOriginalOutDir;",
    );
    await generateLocalFederatedTypes({
      ...exclusiveInput,
      exclusiveSlot: undefined,
      appDir: second.folder,
      name: second.name,
      configFile: second.configFile,
    });
    assert.equal(fs.readFileSync(path.join(second.folder, "generation-mode"), "utf8"), "parallel");
    assert.equal(fs.existsSync(path.join(second.folder, "sdk-assets-ran")), true);

    const workspaceInput = {
      ...exclusiveInput,
      exclusiveSlot: undefined,
      env: { npm_config_loglevel: "silent", NPM_CONFIG_WORKSPACE: first.name },
    };
    fs.writeFileSync(
      path.join(first.folder, "tsconfig.json"),
      '{"compilerOptions":{"plugins":[{"transform":"typescript-transform-paths","afterDeclarations":true}]}}',
    );
    await generateLocalFederatedTypes(workspaceInput);
    assert.equal(fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"), "parallel");
    const hostApiFlag = process.env[TSPC_API_ENV];
    const runWithApiFlag = async (value?: string, probeOutput?: string) => {
      messages.length = 0;
      await generateLocalFederatedTypes(
        {
          ...workspaceInput,
          experimentalTspcApi: false,
          env: {
            ...workspaceInput.env,
            ...(value === undefined ? {} : { [TSPC_API_ENV]: value }),
            ...(probeOutput === undefined ? {} : { FIXTURE_API_OUTPUT: probeOutput }),
          },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        log,
      );
    };
    const apiDecision = () => messages.find((line) => line.startsWith("types.rebuild.tspc-api "));
    try {
      delete process.env[TSPC_API_ENV];
      await runWithApiFlag();
      assert.match(
        apiDecision() ?? "",
        /decision=environment-unset hostEnvPresent=false hostEnabled=false workerEnvPresent=false workerEnabled=false$/,
      );
      await runWithApiFlag("true", "process-exit");
      assert.match(
        apiDecision() ?? "",
        /decision=cli-fallback-probe-failed hostEnvPresent=false hostEnabled=false workerEnvPresent=true workerEnabled=true processFailure=exit-code exitCode=23$/,
      );
      assert.ok(messages.some((line) => /step=tspc-files-api .*succeeded=false$/.test(line)));
      assert.ok(messages.some((line) => /step=--listFilesOnly .*succeeded=true$/.test(line)));
      assert.ok(messages.every((line) => !/private-api-(stdout|stderr)/.test(line)));

      await runWithApiFlag("true", "config-change");
      assert.match(apiDecision() ?? "", /decision=cli-fallback-probe-config-changed\b/);
      assert.ok(messages.some((line) => /step=--listFilesOnly .*succeeded=true$/.test(line)));

      await runWithApiFlag("true", "private-probe-output");
      assert.match(apiDecision() ?? "", /decision=cli-fallback-unverified-file-list\b/);
      assert.ok(messages.some((line) => /step=--listFilesOnly .*succeeded=true$/.test(line)));
      assert.ok(messages.every((line) => !line.includes("private-probe-output")));

      await runWithApiFlag("true", `${path.join(first.folder, "index.ts")}\n`);
      assert.match(apiDecision() ?? "", /settingEnabled=false decision=selected\b/);
      assert.ok(messages.some((line) => /step=tspc-files-api .*succeeded=true$/.test(line)));
      assert.ok(messages.every((line) => !line.includes("step=--listFilesOnly")));

      messages.length = 0;
      const settingsBuild = await rebuildAllTypes(
        f.context(
          [first, second].map((app): LocalApp => ({
            ...app,
            compilerInstance: "tspc",
            launchEnvironment: {
              envMode: "development",
              env:
                app === first
                  ? { FIXTURE_API_OUTPUT: `${path.join(first.folder, "index.ts")}\n` }
                  : { [TSPC_API_ENV]: "false" },
            },
          })),
          { buildConcurrency: 2, experimentalTspcApi: true, useBuildCache: false, log },
        ),
      );
      assert.deepEqual(settingsBuild.failed, []);
      assert.deepEqual(settingsBuild.rebuilt.sort(), [first.name, second.name]);
      assert.ok(
        messages.some(
          (line) =>
            line.includes("types.rebuild.all.plan ") && line.includes("experimentalTspcApi=true"),
        ),
      );
      assert.ok(
        messages.some((line) =>
          line.includes(
            "app=first settingEnabled=true decision=selected hostEnvPresent=false hostEnabled=false workerEnvPresent=false workerEnabled=false",
          ),
        ),
      );
      assert.ok(
        messages.some((line) =>
          line.includes(
            "app=second settingEnabled=true decision=cli-fallback-probe-config-invalid hostEnvPresent=false hostEnabled=false workerEnvPresent=true workerEnabled=false processFailure=exit-code exitCode=41",
          ),
        ),
        messages.filter((line) => line.startsWith("types.rebuild.tspc-api ")).join("\n"),
      );
      assert.ok(
        messages.some((line) => /app=second .*step=--listFilesOnly .*succeeded=true$/.test(line)),
      );
      assert.ok(messages.every((line) => !line.includes("mode=exclusive-retry")));
      for (const app of [first, second]) {
        assert.equal(fs.readFileSync(path.join(app.folder, "generation-mode"), "utf8"), "parallel");
      }

      process.env[TSPC_API_ENV] = "true";
      await runWithApiFlag("private-test-value");
      assert.match(
        apiDecision() ?? "",
        /decision=environment-disabled hostEnvPresent=true hostEnabled=true workerEnvPresent=true workerEnabled=false$/,
      );
      assert.ok(messages.every((line) => !line.includes("private-test-value")));

      const transformerManifest = path.join(transformer, "package.json");
      const originalManifest = fs.readFileSync(transformerManifest, "utf8");
      fs.writeFileSync(
        transformerManifest,
        JSON.stringify({
          ...JSON.parse(originalManifest),
          version: "3.5.5",
        }),
      );
      try {
        await runWithApiFlag();
        assert.match(
          apiDecision() ?? "",
          /decision=unsupported-transformer-version hostEnvPresent=true hostEnabled=true workerEnvPresent=true workerEnabled=true$/,
        );
        assert.ok(messages.some((line) => /step=--listFilesOnly .*succeeded=true$/.test(line)));
        assert.equal(
          fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"),
          "parallel",
        );
      } finally {
        fs.writeFileSync(transformerManifest, originalManifest);
      }

      messages.length = 0;
      const isolatedModeRequired = await rebuildAllTypes(
        f.context([first], { target: first.name, buildConcurrency: 2, log }),
      );
      assert.deepEqual(isolatedModeRequired.rebuilt, [first.name]);
      assert.match(
        apiDecision() ?? "",
        /decision=isolated-mode-required hostEnvPresent=true hostEnabled=true workerEnvPresent=true workerEnabled=true$/,
      );

      for (const failure of [
        { version: "private-version-output", reason: "unexpected-version", processFields: "" },
        {
          version: "output-limit",
          reason: "warm-up-failed",
          processFields: " processFailure=output-limit",
        },
      ]) {
        messages.length = 0;
        const warmUpFailures = [
          { app: first, ...failure },
          {
            app: second,
            version: "exit",
            reason: "warm-up-failed",
            processFields: " processFailure=exit-code exitCode=17",
          },
        ];
        const workspace = await rebuildAllTypes(
          f.context(
            warmUpFailures.map(({ app, version }) => ({
              ...app,
              compilerInstance: "tspc",
              launchEnvironment: { envMode: "development", env: { FIXTURE_TSPC_VERSION: version } },
            })),
            { buildConcurrency: 2, experimentalTsPatchCache: true, useBuildCache: false, log },
          ),
        );
        assert.deepEqual(workspace.failed, []);
        assert.deepEqual(workspace.rebuilt.sort(), [first.name, second.name]);
        for (const { app, reason, processFields } of warmUpFailures) {
          const appLog = messages.filter((line) => line.includes(` app=${app.name} `));
          assert.ok(
            appLog.some((line) =>
              line.endsWith(
                `decision=cli-fallback-${reason} hostEnvPresent=true hostEnabled=true workerEnvPresent=true workerEnabled=true${processFields}`,
              ),
            ),
          );
          assert.ok(appLog.some((line) => /step=tspc-cache-warm-up .*succeeded=false$/.test(line)));
          assert.ok(appLog.some((line) => /step=--listFilesOnly .*succeeded=true$/.test(line)));
          assert.ok(appLog.every((line) => !line.includes("mode=exclusive-retry")));
          assert.equal(
            fs.readFileSync(path.join(app.folder, "generation-mode"), "utf8"),
            "parallel",
          );
        }
        assert.ok(messages.every((line) => !/private-(version-output|warm-up-)/.test(line)));
      }
    } finally {
      if (hostApiFlag === undefined) delete process.env[TSPC_API_ENV];
      else process.env[TSPC_API_ENV] = hostApiFlag;
    }
    const callsBeforeNpxRejection = fs.readFileSync(compilerCalls, "utf8");
    await assert.rejects(
      generateLocalFederatedTypes({
        ...workspaceInput,
        env: { ...workspaceInput.env, npm_config_node_options: "--no-warnings" },
      }),
      (error: unknown) =>
        error instanceof DiagnosticError && error.details.parallelCheck === "npx-node-options",
    );
    assert.equal(fs.readFileSync(compilerCalls, "utf8"), callsBeforeNpxRejection);

    const npxFixture = path.join(root, "npx-fixture");
    fs.mkdirSync(npxFixture);
    fs.writeFileSync(
      path.join(npxFixture, "npx"),
      "#!/bin/sh\nprintf '%s\\n' \"$FIXTURE_NPX_REPLY\"\n",
      { mode: 0o755 },
    );
    const replyFields = Array<string>(8).fill("private-npx-output");
    const malformedApps = [
      { app: first, reply: [...replyFields, "end", "extra-output"] },
      { app: second, reply: [...replyFields, "missing-marker"] },
    ].map(({ app, reply }) => ({
      ...app,
      launchEnvironment: {
        envMode: "development",
        env: {
          PATH: [npxFixture, process.env.PATH ?? ""].join(path.delimiter),
          FIXTURE_NPX_REPLY: reply.join("\n"),
        },
      },
    }));
    messages.length = 0;
    const malformedNpx = await rebuildAllTypes(
      f.context(malformedApps, { buildConcurrency: 2, log }),
    );
    assert.deepEqual(malformedNpx.failed, []);
    assert.deepEqual(malformedNpx.rebuilt.sort(), [first.name, second.name]);
    for (const [app, lines, endLine] of [
      [first, 10, 9],
      [second, 9, 0],
    ] as const) {
      assert.ok(
        messages.some((line) =>
          line.includes(
            `types.rebuild.all.exclusive app=${app.name} reason=parallel-output check=npx-path-reply npxReplyLines=${lines} npxEndLine=${endLine}`,
          ),
        ),
      );
      assert.equal(fs.readFileSync(path.join(app.folder, "generation-mode"), "utf8"), "exclusive");
    }
    assert.ok(messages.every((line) => !line.includes("private-npx-output")));
    assert.equal(fs.readFileSync(compilerCalls, "utf8"), callsBeforeNpxRejection);

    const disabledTransformer = `${transformer}.disabled`;
    fs.renameSync(transformer, disabledTransformer);
    try {
      await assert.rejects(
        generateLocalFederatedTypes({
          ...workspaceInput,
          env: { ...workspaceInput.env, FIXTURE_STAGED: "1" },
        }),
        (error: unknown) =>
          error instanceof DiagnosticError &&
          error.details.parallelCheck === "compiler-transformers-unverified" &&
          error.details.errorCode === "MODULE_NOT_FOUND",
      );
      messages.length = 0;
      const missingTransformer = await rebuildAllTypes(
        f.context([first, second], { buildConcurrency: 2, log }),
      );
      assert.deepEqual(missingTransformer.failed, []);
      assert.ok(
        messages.some((line) =>
          line.includes(
            "types.rebuild.all.exclusive app=first reason=parallel-output check=compiler-transformers-unverified errorCode=MODULE_NOT_FOUND",
          ),
        ),
      );
      assert.equal(
        fs.readFileSync(path.join(first.folder, "generation-mode"), "utf8"),
        "exclusive",
      );
    } finally {
      fs.renameSync(disabledTransformer, transformer);
    }

    const shell = path.join(root, "shell.sh");
    const shellRan = path.join(root, "shell-ran");
    fs.writeFileSync(shell, `#!/bin/sh\ntouch "${shellRan}"\nexec /bin/sh "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, ".npmrc"), `script-shell=${shell}\n`);
    fs.writeFileSync(path.join(second.folder, ".npmrc"), "script-shell=/bin/sh\n");
    fs.writeFileSync(
      path.join(second.folder, "node_modules/@module-federation/dts-plugin/package.json"),
      '{"version":"2.9.0"}',
    );
    const sdkReads = fs.readFileSync(path.join(second.folder, "sdk-config-reads"), "utf8");
    const customShell = await rebuildAllTypes(f.context([first, second], { buildConcurrency: 2 }));
    assert.deepEqual(customShell.failed, []);
    assert.equal(fs.readFileSync(path.join(second.folder, "generation-mode"), "utf8"), "exclusive");
    assert.equal(fs.readFileSync(path.join(second.folder, "sdk-config-reads"), "utf8"), sdkReads);
    await assert.rejects(
      generateLocalFederatedTypes(workspaceInput),
      (error: unknown) =>
        error instanceof DiagnosticError && error.details.reason === "parallel-output",
    );
    assert.equal(fs.existsSync(shellRan), false);
  },
);

test("parallel generation checks SDK output paths and requires exclusive access for hooks", async (t) => {
  const f = fixture(t);
  const { name, folder } = f.app("fixture-app", 4501);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  const tempConfigDir = path.join(folder, "node_modules/.federation");
  const shared = path.join(path.dirname(folder), "shared-output");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(folder, "tsconfig.json"), "{}");
  fs.writeFileSync(
    configFile,
    `const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: ${JSON.stringify(name)}, exposes: { "./index": "./index.ts" },
  dts: { generateTypes: {
    compilerInstance: process.env.FIXTURE_BUILD_HOOK || process.env.FIXTURE_PLAIN_TSC ? "tsc" : "tsc --pretty false",
    deleteTypesFolder: false,
    generateAPITypes: !process.env.FIXTURE_BUILD_HOOK,
    afterGenerate: process.env.FIXTURE_BUILD_HOOK ? () => require("node:fs").appendFileSync("hook-runs", "run\\n") : undefined
  } }
})] };`,
  );
  installGeneratorFixture(
    folder,
    `fs.appendFileSync("sdk-emits", "x");
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, 0x41]));`,
  );
  fs.appendFileSync(
    path.join(folder, "node_modules/@module-federation/dts-plugin/core.js"),
    `
const readConfig = exports.retrieveRemoteConfig;
exports.retrieveRemoteConfig = options => {
  const config = readConfig(options);
  config.tsConfig.compilerOptions = {
    rootDir: options.context,
    outDir: path.join(options.context, "dist/@mf-types/compiled-types"),
    incremental: true,
    tsBuildInfoFile: options.moduleFederationConfig.name === "implicit" ? null : "./fixture.tsbuildinfo"
  };
  return { ...config, remoteOptions: options };
};
exports.retrieveMfTypesPath = (_config, options) => {
  require("node:fs").appendFileSync(path.join(options.context, "sdk-write-paths"), "x");
  return path.join(options.context, "dist/@mf-types");
};
exports.retrieveTypesAssetsInfo = options => ({
  apiTypesPath: path.join(options.context, "dist/@mf-types.d.ts"),
  zipTypesPath: path.join(options.context, "dist/@mf-types.zip")
});`,
  );
  const remote = {
    context: folder,
    generateAPITypes: true,
    moduleFederationConfig: { exposes: { "./index": "./index.ts" } },
  };
  const inspectOutput = (
    options: typeof remote & { deleteTsConfig?: boolean; abortOnError?: boolean } = remote,
    prepareStage = () => undefined,
  ) =>
    prepareCompilerOutput(
      createRequire(configFile),
      options,
      folder,
      undefined,
      true,
      prepareStage,
      (_phase, work) => work(),
    );
  const compiler = await inspectOutput();
  const outputs = await compiler?.writePaths?.();
  assert.ok(outputs?.paths.includes(path.join(tempConfigDir, "fixture.tsbuildinfo")));
  const tspc = { ...remote, compilerInstance: "tspc", deleteTypesFolder: true };
  await assert.rejects(
    parallelCompilerContext(createRequire(configFile), tspc, folder, undefined),
    (error: unknown) =>
      error instanceof DiagnosticError && error.details.parallelCheck === "ts-patch-launcher",
  );

  const input = {
    appDir: folder,
    name,
    configFile,
    envMode: "development",
    workspaceFingerprint: "fixture",
    parallel: true,
  };
  const needsExclusive = (error: unknown) =>
    error instanceof DiagnosticError && error.details.reason === "parallel-output";
  assert.equal((await generateLocalFederatedTypes(input)).current, false);
  await assert.rejects(
    generateLocalFederatedTypes({ ...input, env: { FIXTURE_BUILD_HOOK: "1" } }),
    needsExclusive,
  );
  const withHook = { ...input, parallel: false, env: { FIXTURE_BUILD_HOOK: "1" } };
  const hooked = await generateLocalFederatedTypes(withHook);
  assert.equal(hooked.cacheReason, "after-generate-hook");
  assert.equal(hooked.inputsFingerprint, null);
  const { inputs: legacyInputs } = await listCacheInputs(
    createRequire(configFile),
    { ...remote, generateAPITypes: false },
    folder,
    undefined,
    (_phase, work) => work(),
  );
  assert.ok(legacyInputs);
  const confirmed = {
    zipPath: hooked.zipPath,
    zipHash: hooked.zipHash,
    inputsFingerprint: await compilerInputsFingerprint(input.workspaceFingerprint, legacyInputs),
  };
  const repeated = await generateLocalFederatedTypes({ ...withHook, confirmed });
  assert.equal(repeated.cacheReason, "after-generate-hook");
  assert.equal(repeated.current, false);
  assert.equal(fs.readFileSync(path.join(folder, "hook-runs"), "utf8"), "run\nrun\n");

  const manifest = path.join(folder, "node_modules/typescript/package.json");
  const originalManifest = fs.readFileSync(manifest);
  const probe = path.join(folder, "node_modules/typescript/count-tsc.cjs");
  const realTsc = path.join(
    path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
    "bin/tsc",
  );
  const count = (name: string) => fs.readFileSync(path.join(folder, name), "utf8").length;
  fs.writeFileSync(manifest, JSON.stringify({ version: "5.9.3", bin: { tsc: "./count-tsc.cjs" } }));
  fs.writeFileSync(
    probe,
    `
const fs = require("node:fs");
const project = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--project") + 1]));
if (process.argv.includes("--showConfig")) {
  fs.appendFileSync("tsc-shows", "x");
  if (fs.existsSync("changed-output")) project.compilerOptions.outDir = fs.readFileSync("changed-output", "utf8");
  console.log(JSON.stringify(project));
}
else {
  fs.appendFileSync("tsc-lists", "x");
  if (process.env.CHANGE_OUTPUT) fs.writeFileSync("changed-output", process.env.CHANGE_OUTPUT);
  if (process.env.CHANGE_IMPORT) {
    const listing = require("node:child_process").execFileSync(process.execPath,
      [${JSON.stringify(realTsc)}, ...process.argv.slice(2)], { encoding: "utf8" });
    process.stdout.write(listing);
    if (listing.split(/\\r?\\n/).includes(process.env.CHANGE_IMPORT))
      fs.writeFileSync("found-import", "x");
    else fs.writeFileSync(project.files[0], 'export * from "../shared-output/outside";');
  } else {
    for (const file of project.files) console.log(file);
    if (process.env.EXTRA_INPUT) console.log(process.env.EXTRA_INPUT);
  }
}`,
  );
  const plain = { ...input, env: { FIXTURE_PLAIN_TSC: "1" } };
  try {
    const cold = await generateLocalFederatedTypes({ ...plain, cacheBypass: "cache-disabled" });
    assert.ok(cold.inputsFingerprint);
    assert.equal(count("tsc-lists"), 2);
    const shows = count("tsc-shows");
    const writePaths = count("sdk-write-paths");
    const emits = count("sdk-emits");
    const confirmed = {
      zipPath: cold.zipPath,
      zipHash: cold.zipHash,
      inputsFingerprint: cold.inputsFingerprint,
    };
    assert.equal((await generateLocalFederatedTypes({ ...plain, confirmed })).current, true);
    assert.equal(count("tsc-lists"), 3);
    assert.equal(count("tsc-shows"), shows);
    assert.equal(count("sdk-write-paths"), writePaths);
    assert.equal(count("sdk-emits"), emits);
    const outside = path.join(shared, "outside.ts");
    fs.writeFileSync(outside, "export {};");
    await assert.rejects(
      generateLocalFederatedTypes({ ...plain, env: { ...plain.env, EXTRA_INPUT: outside } }),
      needsExclusive,
    );
    assert.equal(count("tsc-lists"), 5);
    // Keep the SDK project and effective options fixed while an import becomes reachable
    // between ZIP discovery and emit. The second probe must see the external source.
    const source = path.join(folder, "index.ts");
    const before = fs.readFileSync(source);
    await assert.rejects(
      generateLocalFederatedTypes({ ...plain, env: { ...plain.env, CHANGE_IMPORT: outside } }),
      needsExclusive,
    );
    assert.match(fs.readFileSync(source, "utf8"), /shared-output/);
    assert.equal(count("found-import"), 1);
    assert.equal(count("tsc-lists"), 7);
    assert.equal(count("sdk-emits"), emits);
    fs.writeFileSync(source, before);
    await assert.rejects(
      generateLocalFederatedTypes({ ...plain, env: { ...plain.env, CHANGE_OUTPUT: shared } }),
      needsExclusive,
    );
    assert.equal(count("sdk-emits"), emits);
    fs.unlinkSync(path.join(folder, "changed-output"));
    for (const extension of ["ts", "mts", "cts"]) {
      const external = path.join(shared, `external.D.${extension}`);
      fs.writeFileSync(external, "export const value = 1;");
      await assert.rejects(
        generateLocalFederatedTypes({ ...plain, env: { ...plain.env, EXTRA_INPUT: external } }),
        (error: unknown) =>
          error instanceof DiagnosticError &&
          error.details.reason === "parallel-output" &&
          error.details.parallelCheck === "compiler-graph-outside-root-dir",
      );
      assert.equal(count("sdk-emits"), emits);
    }
    const declarations = ["ts", "mts", "cts"].map((extension) => {
      const file = path.join(shared, `shared.d.${extension}`);
      fs.writeFileSync(file, "export declare const value: number;");
      return file;
    });
    await generateLocalFederatedTypes({
      ...plain,
      env: { ...plain.env, EXTRA_INPUT: declarations.join("\n") },
    });
    assert.equal(count("sdk-emits"), emits + 1);
  } finally {
    fs.writeFileSync(manifest, originalManifest);
  }

  const api = path.join(folder, "dist/@mf-types.d.ts");
  const sharedApi = path.join(shared, "api.d.ts");
  fs.writeFileSync(sharedApi, "export {};\n");
  fs.symlinkSync(sharedApi, api, "file");
  await assert.rejects(generateLocalFederatedTypes(input), needsExclusive);
  fs.unlinkSync(api);

  const types = path.join(folder, "dist/@mf-types");
  const nested = path.join(types, "compiled-types");
  fs.mkdirSync(nested, { recursive: true });
  const declaration = path.join(nested, "existing.d.ts");
  fs.symlinkSync(sharedApi, declaration, "file");
  await assert.rejects(generateLocalFederatedTypes(input), needsExclusive);
  fs.unlinkSync(declaration);

  const config = path.join(folder, "tsconfig.json");
  fs.writeFileSync(
    path.join(shared, "base.json"),
    JSON.stringify({ compilerOptions: { module: "amd", outFile: "./shared.js" } }),
  );
  fs.writeFileSync(config, JSON.stringify({ extends: "../shared-output/base.json" }));
  const compilerPackage = path.join(folder, "node_modules/typescript/package.json");
  const originalCompiler = fs.readFileSync(compilerPackage);
  const fakeTsc = path.join(path.dirname(compilerPackage), "tsc.cjs");
  const shownConfig = JSON.stringify({
    compilerOptions: { outDir: nested, outFile: path.join(shared, "shared.js") },
  });
  // Model the TypeScript versions that accept outFile and report it in the effective config.
  fs.writeFileSync(
    fakeTsc,
    `console.log(process.argv.includes("--showConfig") ? ${JSON.stringify(shownConfig)} : ${JSON.stringify(path.join(folder, "index.ts"))});`,
  );
  fs.writeFileSync(compilerPackage, JSON.stringify({ bin: { tsc: fakeTsc } }));
  const inherited = await inspectOutput();
  assert.ok(inherited?.writePaths);
  await assert.rejects(
    inherited.writePaths(),
    (error: unknown) =>
      error instanceof DiagnosticError && error.details.parallelCheck === "compiler-out-file",
  );
  await assert.rejects(generateLocalFederatedTypes(input), needsExclusive);
  const implicitConfig = JSON.stringify({
    compilerOptions: { outDir: nested, incremental: true, tsBuildInfoFile: "./" },
  });
  fs.writeFileSync(
    fakeTsc,
    `console.log(process.argv.includes("--showConfig") ? ${JSON.stringify(implicitConfig)} : ${JSON.stringify(path.join(folder, "index.ts"))});`,
  );
  const implicitRemote = {
    ...remote,
    moduleFederationConfig: { ...remote.moduleFederationConfig, name: "implicit" },
  };
  const implicit = await inspectOutput(implicitRemote);
  assert.ok(implicit?.writePaths);
  await assert.rejects(
    implicit.writePaths(),
    (error: unknown) =>
      error instanceof DiagnosticError &&
      error.details.parallelCheck === "compiler-build-info-path-unavailable",
  );
  const pluginConfig = path.join(shared, "with-plugin.json");
  fs.writeFileSync(
    pluginConfig,
    JSON.stringify({ compilerOptions: { plugins: [{ transform: "./fixture-transform.cjs" }] } }),
  );
  fs.writeFileSync(config, JSON.stringify({ extends: "../shared-output/with-plugin.json" }));
  // Model patched TypeScript 5, which retains compiler plugins in --showConfig.
  fs.writeFileSync(
    fakeTsc,
    `const fs = require("node:fs");
if (process.argv.includes("--showConfig")) {
  const project = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--project") + 1]));
  const app = JSON.parse(fs.readFileSync(project.extends));
  console.log(fs.readFileSync(require("node:path").resolve(require("node:path").dirname(project.extends), app.extends), "utf8"));
} else console.log(${JSON.stringify(path.join(folder, "index.ts"))});`,
  );
  const transformed = await inspectOutput();
  assert.ok(transformed?.writePaths);
  const rejectsTransformers = (error: unknown) =>
    error instanceof DiagnosticError &&
    error.details.parallelCheck === "compiler-transformers-unverified";
  await assert.rejects(transformed.writePaths(), rejectsTransformers);
  const remoteWithArguments = { ...remote, compilerInstance: "tsc --pretty false" };
  const withArguments = await inspectOutput(remoteWithArguments);
  assert.ok(withArguments?.writePaths);
  await assert.rejects(withArguments.writePaths(), rejectsTransformers);
  assert.deepEqual(
    await listCacheInputs(
      createRequire(configFile),
      remoteWithArguments,
      folder,
      undefined,
      (_phase, work) => work(),
    ),
    { inputs: null, reason: "compiler-unverified", detail: "unsupported-compiler" },
  );
  fs.writeFileSync(
    pluginConfig,
    JSON.stringify({ compilerOptions: { plugins: [{ name: "fixture-language-service" }] } }),
  );
  assert.ok((await inspectOutput())?.writePaths);
  fs.writeFileSync(
    pluginConfig,
    JSON.stringify({ compilerOptions: { incremental: true, declarationMap: true } }),
  );
  let staged = false;
  const prepareStage = () => {
    staged = true;
    return undefined;
  };
  const mapped = await inspectOutput(remote, prepareStage);
  assert.ok(mapped?.freshBuildInfo);
  assert.equal(staged, false);
  fs.writeFileSync(pluginConfig, JSON.stringify({ compilerOptions: { incremental: true } }));
  const retainedCompilerConfig = await inspectOutput(
    { ...remote, deleteTsConfig: false },
    prepareStage,
  );
  assert.equal(staged, false);
  assert.equal(retainedCompilerConfig?.writePaths, undefined);
  await inspectOutput({ ...remote, abortOnError: false }, prepareStage);
  assert.equal(staged, false);
  await inspectOutput(remote, prepareStage);
  assert.equal(staged, true);
  fs.writeFileSync(compilerPackage, originalCompiler);
  fs.writeFileSync(config, "{}");

  fs.rmdirSync(tempConfigDir);
  fs.symlinkSync(shared, tempConfigDir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(generateLocalFederatedTypes(input), needsExclusive);
});

test("ZIP verification reads extracted file contents only when requested", async (t) => {
  const { folder } = fixture(t).app("producer", 4501);
  const text = "export type Value = string;";
  const bytes = Buffer.concat([Buffer.from([80, 75, 3, 4]), Buffer.from(text)]);
  const readFileSync = fs.readFileSync;
  const extractedReads: string[] = [];
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
    const [file] = args;
    if (
      typeof file === "string" &&
      path.basename(file) === "index.d.ts" &&
      path.basename(path.dirname(file)).startsWith("mf-install-check-")
    )
      extractedReads.push(file);
    return Reflect.apply(readFileSync, fs, args);
  });

  assert.equal(await verifyArchiveBytes(bytes, folder), undefined);
  assert.deepEqual(extractedReads, []);
  const contents = await verifyArchiveBytes(bytes, folder, async (_folder, files) =>
    files.map(({ name, bytes }) => [name, Buffer.from(bytes).toString("utf8")]),
  );
  assert.deepEqual(contents, [["index.d.ts", text]]);
  assert.equal(extractedReads.length, 1);
  assert.equal(fs.existsSync(path.dirname(extractedReads[0])), false);

  const profiles: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => profiles.push(line) });
  const noIndex = async () => {
    throw new Error("fixture index unavailable");
  };
  assert.equal(await verifyArchiveBytes(bytes, folder, noIndex, log, true), undefined);
  assert.match(profiles[0] ?? "", /\bindexBuilt=false indexBuildMs=\d+$/);
  await assert.rejects(verifyArchiveBytes(bytes, folder, noIndex), /fixture index unavailable/);
});

for (const reason of ["file-count-limit", "expanded-size-limit"] as const) {
  test(`ZIP verification skips optional index reads at the ${reason}`, async (t) => {
    const { folder } = fixture(t).app("producer", 4501);
    const decoder = path.join(path.dirname(folder), "node_modules/adm-zip/index.js");
    fs.appendFileSync(
      decoder,
      `
const extract = module.exports.prototype.extractAllTo;
module.exports.prototype.extractAllTo = function (dir) {
  extract.call(this, dir);
  fs.writeFileSync(path.join(dir, "second.d.ts"), this.content);
};
`,
    );
    const isStaging = (file: unknown): file is string =>
      typeof file === "string" && path.basename(file).startsWith("mf-install-check-");
    if (reason === "file-count-limit") {
      const readDirectory = fs.readdirSync;
      t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readDirectory>) =>
        isStaging(args[0])
          ? Array<string>(MAX_ARCHIVE_INDEX_ENTRIES + 1).fill("index.d.ts")
          : Reflect.apply(readDirectory, fs, args),
      );
    } else {
      const stat = fs.lstatSync;
      t.mock.method(fs, "lstatSync", (...args: Parameters<typeof stat>) => {
        const info = Reflect.apply(stat, fs, args);
        if (info && typeof args[0] === "string" && isStaging(path.dirname(args[0]))) {
          info.size = MAX_ARCHIVE_INDEX_EXPANDED_BYTES / 2 + 1;
        }
        return info;
      });
    }
    const readFile = fs.readFileSync;
    const stageReads: string[] = [];
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
      if (typeof args[0] === "string" && isStaging(path.dirname(args[0]))) {
        stageReads.push(args[0]);
      }
      return Reflect.apply(readFile, fs, args);
    });
    const profiles: string[] = [];
    const log = createLogger({ enabled: () => true, write: (_level, line) => profiles.push(line) });
    let inspected = false;
    const bytes = Buffer.concat([Buffer.from([80, 75, 3, 4]), Buffer.from("export {};")]);
    const index = await verifyArchiveBytes(
      bytes,
      folder,
      async () => {
        inspected = true;
      },
      log,
      true,
    );
    assert.equal(index, undefined);
    assert.equal(inspected, false);
    assert.deepEqual(stageReads, []);
    assert.match(profiles[0] ?? "", new RegExp(`\\bindexBuilt=false indexSkipReason=${reason}\\b`));
    assert.doesNotMatch(profiles[0] ?? "", /\breadFilesMs=/);
  });
}

test("an on-demand index for a cached producer ZIP logs the skip and falls back to installation", async (t) => {
  const f = fixture(t);
  const producer = f.app("producer", 4501);
  const consumer = f.app("consumer", 4502);
  const decoder = path.join(path.dirname(producer.folder), "node_modules/adm-zip/index.js");
  fs.appendFileSync(
    decoder,
    `
const extract = module.exports.prototype.extractAllTo;
module.exports.prototype.extractAllTo = function (dir) {
  extract.call(this, dir);
  if (path.basename(dir).startsWith("mf-install-check-")) {
    fs.truncateSync(path.join(dir, "index.d.ts"), ${MAX_ARCHIVE_INDEX_EXPANDED_BYTES + 1});
  }
};
`,
  );
  const declaration = "export type Value = number;";
  const { zipPath, zipHash } = writeZip(
    path.join(producer.folder, "dist/@mf-types.zip"),
    declaration,
  );
  const file = typeFile(consumer, producer.name);
  const destination = path.dirname(file);
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(file, "previous declaration");

  const messages: string[] = [];
  const log = createLogger({
    enabled: (level) => level === "debug",
    write: (_level, line) => messages.push(line),
  });
  const install = createLocalTypesInstallBatch();
  const input = { zipPath, expectedZipHash: zipHash, appDir: consumer.folder, destination, log };
  const cached = { appDir: producer.folder, checkOnDemand: true } as const;
  await assert.rejects(
    install({ ...input, expectedZipHash: "0".repeat(64) }, true, cached),
    /ZIP changed/,
  );
  assert.equal(fs.readFileSync(file, "utf8"), "previous declaration");

  const result = await install(input, true, cached);
  assert.equal(result.changed, true);
  assert.equal(result.zipHash, zipHash);
  assert.equal(fs.readFileSync(file, "utf8"), declaration);
  const [profile] = messages.filter((line) => line.startsWith("types.archive.verify.profile "));
  assert.match(profile ?? "", /\bindexBuilt=false indexSkipReason=expanded-size-limit\b/);
  assert.doesNotMatch(profile ?? "", /\breadFilesMs=/);
});

test("a verified producer ZIP is compared without indexing it again for consumers", async (t) => {
  const f = fixture(t);
  const producer = f.app("producer", 4501);
  const options = { consumeTypes: true, remotes: [remote(producer)] };
  const first = f.app("first", 4502, options);
  const second = f.app("second", 4503, options);
  const stale = f.app("stale", 4504, options);
  const differentSpelling = f.app("differentSpelling", 4505, options);
  const destination = (app: LocalApp) => path.dirname(typeFile(app, producer.name));
  const current = "export type Value = string;";
  const latest = "export type Value = number;";
  producer.configFile = path.join(producer.folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    producer.configFile,
    `const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({ name: "producer", exposes: { ".": "./index.ts" },
dts: { generateTypes: { compilerInstance: "tspc" } } })] };`,
  );
  const sourceArchive = path.join(producer.folder, "fixture.zip");
  const initial = writeRemoteZip(sourceArchive, current);
  installGeneratorFixture(
    producer.folder,
    `fs.mkdirSync("dist", { recursive: true });
fs.copyFileSync(${JSON.stringify(sourceArchive)}, "dist/@mf-types.zip");`,
  );
  for (const app of [first, second, stale, differentSpelling]) {
    fs.mkdirSync(destination(app), { recursive: true });
    const name = app === differentSpelling ? "INDEX.d.ts" : "index.d.ts";
    fs.writeFileSync(path.join(destination(app), name), app === stale ? "stale" : current);
  }
  const decoder = path.join(path.dirname(producer.folder), "node_modules/adm-zip/index.js");
  const extractions = path.join(producer.folder, "extractions");
  fs.writeFileSync(
    decoder,
    fs
      .readFileSync(decoder, "utf8")
      .replace(
        "this.content = bytes.subarray(4);",
        `const start = 30 + bytes.readUInt16LE(26);
        this.content = bytes.subarray(start, start + bytes.readUInt32LE(18));`,
      )
      .replace(
        "extractAllTo(dir) {",
        `extractAllTo(dir) { fs.appendFileSync(${JSON.stringify(extractions)},
          path.basename(dir).startsWith("mf-install-check-") ? "p" : "c");`,
      ),
  );

  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  const consumers = [first, second, stale, differentSpelling];
  const apps = [producer, ...consumers];
  const generateConsumer = mockGeneration((folder) => {
    const dist = path.join(folder, "dist");
    fs.mkdirSync(dist, { recursive: true });
    return writeRemoteZip(path.join(dist, "@mf-types.zip"), current);
  });
  const producerIndexRequests: (true | undefined)[] = [];
  const io = {
    ...unused,
    generateLocalFederatedTypes: (...args: Parameters<typeof generateLocalFederatedTypes>) => {
      if (args[0].name !== producer.name) return generateConsumer(args[0]);
      producerIndexRequests.push(args[0].buildArchiveIndex);
      return generateLocalFederatedTypes(...args);
    },
  };
  const singleConsumer = await rebuildAllTypes(
    f.context([producer, first], { buildConcurrency: 2, useBuildCache: false, log }),
    io,
  );
  assert.deepEqual(singleConsumer.failed, []);
  assert.deepEqual(singleConsumer.installed, []);
  assert.deepEqual(singleConsumer.rebuilt, [producer.name, first.name]);
  assert.ok(producerIndexRequests.length > 0 && producerIndexRequests.every(Boolean));
  assert.equal(fs.readFileSync(extractions, "utf8"), "p");
  assert.ok(
    messages.some((line) =>
      /app=producer indexRequested=true .*\bindexBuilt=true\b.*\bindexBuildMs=\d+/.test(line),
    ),
  );
  fs.writeFileSync(extractions, "");
  messages.length = 0;
  producerIndexRequests.length = 0;

  const context = f.context(apps, { buildConcurrency: 2, useBuildCache: false, log });
  context.confirmations.saveInstall(
    remoteLink(first.name, remote(producer)),
    "stale-fingerprint",
    initial.zipHash,
    false,
  );
  const result = await rebuildAllTypes(context, io);
  assert.deepEqual(result.failed, []);
  assert.equal(result.rebuilt.length, 5);
  assert.deepEqual(result.installed.map(({ consumer }) => consumer).sort(), [
    differentSpelling.name,
    stale.name,
  ]);
  assert.equal(fs.readFileSync(extractions, "utf8"), "pcc");
  assert.ok(producerIndexRequests.length > 0 && producerIndexRequests.every(Boolean));
  const [producerProfile, ...otherProfiles] = messages.filter((line) =>
    line.startsWith("types.archive.verify.profile"),
  );
  assert.deepEqual(otherProfiles, []);
  assert.match(producerProfile ?? "", /app=producer indexRequested=true zipBytes=\d+/);
  assert.match(producerProfile ?? "", /extractMs=\d+ treeCheckMs=\d+/);
  assert.match(producerProfile ?? "", /\bfiles=1\b/);
  assert.match(producerProfile ?? "", /\breadFilesMs=\d+/);
  assert.match(producerProfile ?? "", /\bindexMs=\d+\b.*\bcleanupMs=\d+\b/);
  for (const app of consumers) {
    assert.deepEqual(fs.readdirSync(destination(app)), ["index.d.ts"]);
    assert.equal(fs.readFileSync(typeFile(app, producer.name), "utf8"), current);
  }
  assert.ok(messages.every((line) => !line.includes("task=archive-comparison")));

  messages.length = 0;
  const rewritten = writeRemoteZip(sourceArchive, latest);
  const allStale = await rebuildAllTypes(context, io);
  assert.deepEqual(allStale.failed, []);
  assert.equal(allStale.installed.length, consumers.length);
  assert.equal(fs.readFileSync(extractions, "utf8"), "pccpcccc");
  for (const app of consumers)
    assert.equal(fs.readFileSync(typeFile(app, producer.name), "utf8"), latest);
  assert.ok(messages.every((line) => !line.includes("task=archive-comparison")));

  const cachedIo = {
    ...io,
    async generateLocalFederatedTypes(input: LocalGenerationInput) {
      if (input.name !== producer.name) return generateConsumer(input);
      return {
        zipPath: path.join(producer.folder, "dist/@mf-types.zip"),
        zipHash: rewritten.zipHash,
        inputsFingerprint: input.workspaceFingerprint,
        current: true,
        cacheReason: "cache-hit" as const,
      };
    },
  };
  for (const mode of ["retained", "missing", "stale", "confirmed"] as const) {
    const confirmations =
      mode === "retained"
        ? context.confirmations
        : createConfirmationStore(context.confirmations.snapshot());
    const warmApps = ["extraFirst", "extraSecond"].map((name, i) => {
      const alias = `${name}-${mode}`;
      const app = f.app(alias, 4510 + i, {
        consumeTypes: true,
        remotes: [remote(producer, alias)],
      });
      const file = typeFile(app, alias);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, latest);
      if (mode === "stale" || mode === "confirmed")
        confirmations.saveInstall(
          remoteLink(app.name, remote(producer, alias)),
          mode === "stale" ? "stale-fingerprint" : treeFingerprint(path.dirname(file)),
          rewritten.zipHash,
          false,
        );
      return app;
    });
    fs.writeFileSync(extractions, "");
    const cached = await rebuildAllTypes(
      {
        ...context,
        apps: [producer, ...warmApps],
        useBuildCache: true,
        confirmations,
      },
      cachedIo,
    );
    assert.deepEqual(cached.failed, []);
    assert.deepEqual(cached.current, [producer.name]);
    assert.deepEqual(cached.installed, []);
    assert.equal(
      fs.readFileSync(extractions, "utf8"),
      mode === "missing" || mode === "stale" ? "p" : "",
    );
  }

  messages.length = 0;
  fs.writeFileSync(extractions, "");
  fs.writeFileSync(typeFile(first, producer.name), "stale");
  const single = await rebuildAllTypes({ ...context, target: first.name }, io);
  assert.deepEqual(single.failed, []);
  assert.deepEqual(single.installed, [{ consumer: first.name, alias: producer.name }]);
  assert.equal(fs.readFileSync(extractions, "utf8"), "pc");
  assert.equal(fs.readFileSync(typeFile(first, producer.name), "utf8"), latest);
  assert.ok(messages.every((line) => !line.includes("task=archive-comparison")));

  first.remotes = [remote(producer), remote(producer, "secondAlias")];
  const aliasFile = typeFile(first, "secondAlias");
  fs.mkdirSync(path.dirname(aliasFile), { recursive: true });
  fs.writeFileSync(aliasFile, latest);
  const aliases = await rebuildAllTypes({ ...context, target: first.name }, io);
  assert.deepEqual(aliases.failed, []);
  assert.deepEqual(aliases.installed, []);
  assert.equal(fs.readFileSync(extractions, "utf8"), "pcp");

  first.remotes = [
    remote(producer),
    { alias: "externalSecond", name: second.name, url: "https://example.test/mf-manifest.json" },
  ];
  fs.writeFileSync(extractions, "");
  const reachable = await rebuildAllTypes(
    { ...context, target: first.name, confirmations: createConfirmationStore() },
    {
      ...io,
      async installRemoteTypes() {
        return installTypesArchive({
          url: "https://example.test/types.zip",
          appDir: first.folder,
          destination: path.dirname(typeFile(first, "externalSecond")),
          fetchImpl: async () =>
            new Response(Uint8Array.from(zipFixture([{ file: "index.d.ts", text: current }]))),
        });
      },
    },
  );
  assert.deepEqual(reachable.failed, []);
  assert.deepEqual(reachable.rebuilt.sort(), [first.name, producer.name].sort());
  assert.equal(producerIndexRequests.at(-1), true);
  assert.equal(fs.readFileSync(extractions, "utf8"), "p");

  fs.writeFileSync(extractions, "");
  const withFallback = await rebuildAllTypes(
    { ...context, target: first.name, confirmations: createConfirmationStore() },
    {
      ...io,
      async installRemoteTypes() {
        throw new DiagnosticError("manifest unavailable", {
          stage: "manifest",
          reason: "http-status",
          status: 503,
        });
      },
    },
  );
  assert.deepEqual(withFallback.failed, []);
  assert.deepEqual(withFallback.installed, []);
  assert.equal(fs.readFileSync(extractions, "utf8"), "pcc");
});

test("a sole tspc producer and consumer get exclusive slots around parallel siblings", async (t) => {
  const f = fixture(t);
  const producer = f.app("producer", 4501, { compilerInstance: "tspc" });
  const options = { consumeTypes: true, remotes: [remote(producer)], compilerInstance: "tspc" };
  const first = f.app("first", 4502, options);
  const second = f.app("second", 4503, options);
  const consumer = f.app("consumer", 4504, {
    ...options,
    remotes: [remote(first), remote(second)],
  });
  const attempts = new Map<string, boolean>();
  const active = new Set<string>();
  let markBoth!: () => void;
  const both = new Promise<void>((resolve, reject) => {
    markBoth = resolve;
    const timeout = setTimeout(() => reject(new Error("Sibling builds did not overlap")), 5_000);
    t.after(() => clearTimeout(timeout));
  });
  const generate = mockGeneration((folder) =>
    writeZip(path.join(folder, "dist/@mf-types.zip"), path.basename(folder)),
  );
  const report = await rebuildAllTypes(
    f.context([producer, first, second, consumer], { buildConcurrency: 2 }),
    {
      ...unused,
      async generateLocalFederatedTypes(input) {
        assert.equal(input.parallel, true);
        attempts.set(input.name, input.exclusiveSlot === true);
        if (input.exclusiveSlot) assert.equal(active.size, 0);
        active.add(input.name);
        try {
          if (input.name === first.name || input.name === second.name) {
            if (active.size === 2) markBoth();
            await both;
          }
          return await generate(input);
        } finally {
          active.delete(input.name);
        }
      },
    },
  );
  assert.deepEqual(report.failed, []);
  assert.deepEqual(Object.fromEntries(attempts), {
    producer: true,
    first: false,
    second: false,
    consumer: true,
  });
  assert.equal(report.installed.length, 4);
});

test("independent apps prepare dependencies in parallel and reuse them on exclusive retries", async (t) => {
  const f = fixture(t);
  const producer = f.app("producer", 4501);
  const external = {
    alias: "external",
    name: "external",
    url: "https://example.test/mf-manifest.json",
  };
  const remotes = [remote(producer), external];
  const first = f.app("first", 4502, { consumeTypes: true, remotes });
  const second = f.app("second", 4503, { consumeTypes: true, remotes });
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  const fetching = new Set<string>();
  let markBothFetching!: () => void;
  const bothFetching = new Promise<void>((resolve, reject) => {
    markBothFetching = resolve;
    const timeout = setTimeout(
      () => reject(new Error("independent downloads did not overlap")),
      5_000,
    );
    t.after(() => clearTimeout(timeout));
  });
  const attempts = new Map<string, boolean[]>();
  let generating = false;
  const generate = mockGeneration((folder) =>
    writeZip(path.join(folder, "dist/@mf-types.zip"), path.basename(folder)),
  );
  const result = await rebuildAllTypes(
    f.context([producer, first, second], { buildConcurrency: 2, log }),
    {
      ...unused,
      async installRemoteTypes(app) {
        assert.equal(generating, false);
        fetching.add(app.name);
        if (fetching.size === 2) markBothFetching();
        await bothFetching;
        const file = typeFile(app, external.alias);
        const folder = path.dirname(file);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(file, "export type Dependency = string;");
        return { zipHash: "external-zip", filesFingerprint: treeFingerprint(folder) };
      },
      async generateLocalFederatedTypes(input) {
        if (input.name === producer.name) return generate(input);
        const parallel = input.parallel === true;
        attempts.set(input.name, [...(attempts.get(input.name) ?? []), parallel]);
        if (parallel)
          throw new DiagnosticError("needs exclusive output", {
            stage: "generation",
            reason: "parallel-output",
          });
        assert.equal(generating, false);
        generating = true;
        try {
          return await generate(input);
        } finally {
          generating = false;
        }
      },
    },
  );
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.rebuilt.sort(), [first.name, producer.name, second.name]);
  for (const app of [first, second]) {
    assert.deepEqual(attempts.get(app.name), [true, false]);
    assert.equal(
      messages.filter(
        (line) =>
          line.includes("types.rebuild.local-dependency.profile") &&
          line.includes(`app=${app.name} `),
      ).length,
      1,
    );
  }
});

test("an exclusive retry restores only the missing dependency types", async (t) => {
  for (const [label, source, cleanup] of [
    ["deleted local types", "local", "delete"],
    ["deleted remote types", "remote", "delete"],
    ["emptied local types", "local", "empty"],
    ["local types gone when the evidence read fails", "local", "during-read"],
  ] as const) {
    await t.test(label, async (t) => {
      const f = fixture(t);
      const producer = f.app("producer", 4501);
      const external = {
        alias: "external",
        name: "external",
        url: "https://example.test/mf-manifest.json",
      };
      const consumer = f.app("consumer", 4502, {
        consumeTypes: true,
        remotes: [remote(producer), external],
      });
      const missingAlias = source === "local" ? producer.name : external.alias;
      const missingFolder = path.dirname(typeFile(consumer, missingAlias));
      const attempts: boolean[] = [];
      const messages: string[] = [];
      const log = createLogger({
        enabled: () => true,
        write(_level, line) {
          messages.push(line);
          if (
            cleanup === "during-read" &&
            line.includes("types.installed.read-failed") &&
            line.includes(missingFolder)
          )
            fs.rmSync(missingFolder, { recursive: true });
        },
      });
      const inputSnapshots: (readonly [string, string, string][])[] = [];
      let downloads = 0;
      const generate = mockGeneration((folder) =>
        writeZip(path.join(folder, "dist/@mf-types.zip"), path.basename(folder)),
      );
      const result = await rebuildAllTypes(
        f.context([producer, consumer], {
          buildConcurrency: 2,
          log,
          async fingerprintInputs(app, _zip, _tsconfig, dependencies) {
            if (app.name === consumer.name) inputSnapshots.push(dependencies);
            return JSON.stringify(dependencies);
          },
          status(updates) {
            if (
              attempts.length &&
              updates.some(({ app, status }) => app === consumer.name && status === "queued")
            ) {
              if (cleanup === "during-read") {
                fs.symlinkSync(
                  producer.folder,
                  path.join(missingFolder, "invalid-entry"),
                  "junction",
                );
                return;
              }
              fs.rmSync(missingFolder, { recursive: true });
              if (cleanup === "empty") fs.mkdirSync(missingFolder);
            }
          },
        }),
        {
          ...unused,
          async installRemoteTypes(app) {
            const file = typeFile(app, external.alias);
            const folder = path.dirname(file);
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(file, `export type Dependency = ${++downloads};`);
            return { zipHash: `external-${downloads}`, filesFingerprint: treeFingerprint(folder) };
          },
          async generateLocalFederatedTypes(input) {
            if (input.name === consumer.name) {
              const parallel = input.parallel === true;
              attempts.push(parallel);
              if (parallel)
                throw new DiagnosticError("needs exclusive output", {
                  stage: "generation",
                  reason: "parallel-output",
                });
              assert.equal(
                fs.readFileSync(typeFile(consumer, producer.name), "utf8"),
                producer.name,
              );
              assert.equal(
                fs.readFileSync(typeFile(consumer, external.alias), "utf8"),
                `export type Dependency = ${source === "local" ? 1 : 2};`,
              );
            }
            return generate(input);
          },
        },
      );
      assert.deepEqual(result.failed, []);
      assert.deepEqual(result.rebuilt, [producer.name, consumer.name]);
      assert.deepEqual(attempts, [true, false]);
      assert.equal(downloads, source === "local" ? 1 : 2);
      assert.equal(
        messages.filter((line) => line.includes("types.rebuild.local-dependency.profile")).length,
        source === "local" ? 2 : 1,
      );
      assert.deepEqual(inputSnapshots[1], [
        [producer.name, "", treeFingerprint(path.dirname(typeFile(consumer, producer.name)))],
        [
          external.alias,
          external.url,
          treeFingerprint(path.dirname(typeFile(consumer, external.alias))),
        ],
      ]);
    });
  }
});

test("an exclusive retry validates installed types and the producer ZIP", async (t) => {
  for (const [label, change, error, cancelRead, longWorkerWait = true, buildConcurrency = 2] of [
    [
      "changed installed types",
      ({ installed }: { installed: string }) =>
        fs.writeFileSync(installed, "changed while waiting"),
      "Installed dependency types changed while waiting for exclusive generation",
    ],
    [
      "changed producer ZIP",
      ({ zipPath }: { zipPath: string }) => writeZip(zipPath, "changed while waiting"),
      "unzip: local ZIP changed while waiting for exclusive generation",
    ],
    [
      "changed producer ZIP before serial exclusive retry",
      ({ zipPath }: { zipPath: string }) => writeZip(zipPath, "changed before serial retry"),
      "unzip: local ZIP changed while waiting for exclusive generation",
      undefined,
      false,
      1,
    ],
    [
      "unchanged ZIP contents with updated metadata",
      ({ zipPath }: { zipPath: string }) => fs.utimesSync(zipPath, 0, 0),
      undefined,
    ],
    ["unchanged types with a fast initial check", () => {}, undefined, undefined, false],
    [
      "cancelled retry ZIP read",
      ({ zipPath }: { zipPath: string }) => fs.utimesSync(zipPath, 0, 0),
      undefined,
      true,
    ],
  ] as const) {
    await t.test(label, async (t) => {
      const f = fixture(t);
      const producer = f.app("producer", 4501, { compilerInstance: "tspc" });
      const consumer = f.app("consumer", 4502, {
        compilerInstance: "tspc",
        consumeTypes: true,
        remotes: [remote(producer)],
      });
      const installed = typeFile(consumer, producer.name);
      const zipPath = path.join(producer.folder, "dist/@mf-types.zip");
      const attempts: boolean[] = [];
      const controller = new AbortController();
      const messages: string[] = [];
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, producer.name);
      let now = 0;
      t.mock.method(performance, "now", () => (now += longWorkerWait ? 1_100 : 1));
      const log = createLogger({
        enabled: () => true,
        write: (_level, line) => messages.push(line),
      });
      if (cancelRead) {
        const open = fs.promises.open;
        const openArchive = t.mock.method(
          fs.promises,
          "open",
          async (...args: Parameters<typeof open>) => {
            const file = await open(...args);
            if (args[0] !== zipPath || !attempts.length) return file;
            t.mock.method(file, "readFile", async (options?: { signal?: AbortSignal }) => {
              assert.equal(typeof options === "object" && options?.signal, controller.signal);
              controller.abort();
              throw new Error("Node can wrap the signal reason when it aborts a read");
            });
            return file;
          },
        );
        syncBuiltinESMExports();
        t.after(() => {
          openArchive.mock.restore();
          syncBuiltinESMExports();
        });
      }
      const generate = mockGeneration((folder) =>
        writeZip(path.join(folder, "dist/@mf-types.zip"), path.basename(folder)),
      );
      const result = await rebuildAllTypes(
        f.context([producer, consumer], {
          buildConcurrency,
          experimentalTsPatchCache: buildConcurrency === 1,
          signal: controller.signal,
          log,
          status(updates) {
            if (
              attempts.length &&
              updates.some(({ app, status }) => app === consumer.name && status === "queued")
            )
              change({ installed, zipPath });
          },
        }),
        {
          ...unused,
          async generateLocalFederatedTypes(input) {
            if (input.name === producer.name) return generate(input);
            const parallel = input.parallel === true;
            attempts.push(parallel);
            if (parallel)
              throw new DiagnosticError("needs exclusive output", {
                stage: "generation",
                reason: "parallel-output",
              });
            return generate(input);
          },
        },
      );
      const retrySucceeded = !error && !cancelRead;
      assert.equal(controller.signal.aborted, cancelRead === true);
      assert.deepEqual(attempts, retrySucceeded ? [true, false] : [true]);
      assert.deepEqual(
        result.rebuilt,
        retrySucceeded ? [producer.name, consumer.name] : [producer.name],
      );
      assert.deepEqual(result.failed, error ? [{ app: consumer.name, reason: error }] : []);
      const pathSuffix = path.join(consumer.name, consumer.typesFolder, producer.name);
      const retryEvents = messages.filter((line) => line.includes(pathSuffix));
      if (retrySucceeded) {
        assert.ok(!retryEvents.some((line) => line.includes("fingerprint.types.retry")));
        assert.equal(
          retryEvents.filter((line) => /fingerprint\.types\.miss .*fresh=true .*reads=1/.test(line))
            .length,
          3,
        );
        if (longWorkerWait) {
          const profile = messages.find((line) =>
            line.includes("types.rebuild.local-dependency.profile"),
          );
          assert.ok(profile);
          const elapsed = Number(/installedTreeMs=(\d+)/.exec(profile)?.[1]);
          const reads = Number(/installedReadMs=(\d+)/.exec(profile)?.[1]);
          assert.ok(elapsed >= 1000 && reads < 1000, profile);
        }
      }
    });
  }
});

function preloadEvidenceWorker(t: TestContext, source: string): void {
  const preload = `data:text/javascript,${encodeURIComponent(source)}`;
  disposeEvidenceWorker();
  const OriginalWorker = workerThreads.Worker;
  const worker = t.mock.method(
    workerThreads,
    "Worker",
    class extends OriginalWorker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        super(
          filename,
          String(filename).endsWith("/evidence-worker.ts")
            ? {
                ...options,
                execArgv: ["--experimental-strip-types", "--import", preload],
              }
            : options,
        );
      }
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    disposeEvidenceWorker();
    worker.mock.restore();
    syncBuiltinESMExports();
  });
}

test("both installed reads count toward the adaptive exclusive retry", async (t) => {
  const f = fixture(t);
  const producer = f.app("producer", 4501);
  const dependency = remote(producer);
  const secondAlias = remote(producer, "secondAlias");
  const consumer = f.app("consumer", 4502, {
    consumeTypes: true,
    remotes: [dependency, secondAlias],
  });
  const destination = path.dirname(typeFile(consumer, producer.name));
  const entries = Array.from({ length: 32 }, (_, i) => ({
    file: `slow-type-${i}.d.ts`,
    text: `export type Entry = ${i};`,
  }));
  const zipPath = path.join(producer.folder, "dist/@mf-types.zip");
  const bytes = zipFixture(entries);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, bytes);
  const zipHash = createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(
    path.join(path.dirname(producer.folder), "node_modules/adm-zip/index.js"),
    `
const fs = require("node:fs");
const path = require("node:path");
const entries = ${JSON.stringify(entries)};
module.exports = class {
  getEntries() { return entries.map(({ file }) => ({ entryName: file, isDirectory: false })); }
  extractAllTo(dir) {
    for (const { file, text } of entries) fs.writeFileSync(path.join(dir, file), text);
  }
};
`,
  );
  for (const remote of consumer.remotes) {
    const installed = path.dirname(typeFile(consumer, remote.alias));
    fs.mkdirSync(installed, { recursive: true });
    for (const { file, text } of entries) fs.writeFileSync(path.join(installed, file), text);
    f.confirmations.saveInstall(
      remoteLink(consumer.name, remote),
      remote === dependency ? "stale-fingerprint" : treeFingerprint(installed, noLog, true),
      zipHash,
      false,
    );
  }

  // The first pass is slow. The warmed second pass must still retain the first pass's timing.
  preloadEvidenceWorker(
    t,
    `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
let targetReads = 0;
let asyncReads = 0;
let elapsed = 0;
Object.defineProperty(performance, "now", { value: () => elapsed });
const target = ${JSON.stringify(fs.realpathSync.native(destination) + path.sep)};
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const bytes = read(file, ...args);
  if (typeof file === "number") elapsed += 40;
  else if (typeof file === "string" && file.startsWith(target))
    elapsed += ++targetReads <= 16 ? 40 : 10;
  return bytes;
};
const open = fs.promises.open;
fs.promises.open = async (file, ...args) => {
  const handle = await open(file, ...args);
  if (typeof file === "string" && file.startsWith(target)) {
    const readFile = handle.readFile.bind(handle);
    handle.readFile = async (...options) => {
      const bytes = await readFile(...options);
      elapsed += ++asyncReads <= ${entries.length} ? 20 : 5;
      return bytes;
    };
  }
  return handle;
};
syncBuiltinESMExports();
`,
  );

  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  const attempts: boolean[] = [];
  const generate = mockGeneration((folder) =>
    writeZip(path.join(folder, "dist/@mf-types.zip"), "consumer"),
  );
  const result = await rebuildAllTypes(
    f.context([producer, consumer], { buildConcurrency: 2, log }),
    {
      ...unused,
      async generateLocalFederatedTypes(input) {
        if (input.name === producer.name)
          return {
            zipPath,
            zipHash,
            current: true,
            cacheReason: "cache-hit",
            inputsFingerprint: input.workspaceFingerprint,
          };
        const parallel = input.parallel === true;
        attempts.push(parallel);
        if (parallel)
          throw new DiagnosticError("needs exclusive output", {
            stage: "generation",
            reason: "parallel-output",
          });
        messages.push("exclusive generation started");
        return generate(input);
      },
    },
  );

  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.rebuilt, [consumer.name]);
  assert.deepEqual(result.current, [producer.name]);
  assert.deepEqual(result.installed, []);
  assert.deepEqual(attempts, [true, false]);
  const profileIndex = messages.findIndex(
    (line) =>
      line.includes("types.rebuild.local-dependency.profile") &&
      line.includes(`alias=${dependency.alias} `),
  );
  assert.ok(profileIndex >= 0);
  const destinationSuffix = path.join(consumer.name, consumer.typesFolder, dependency.alias);
  const isDestinationEvent = (line: string) => line.includes(destinationSuffix + " ");
  const preparationReads = messages
    .slice(0, profileIndex)
    .filter(isDestinationEvent)
    .filter((line) => /fingerprint\.types\.miss .*reads=32 readConcurrency=4/.test(line))
    .map(
      (line) =>
        Number(/readMs=(\d+)/.exec(line)?.[1]) + Number(/probeReadMs=(\d+)/.exec(line)?.[1]),
    );
  assert.deepEqual(preparationReads, [1280, 320]);
  assert.match(messages[profileIndex], /installedReadMs=1600(?: |$)/);
  const generation = messages.indexOf("exclusive generation started");
  assert.ok(generation >= 0);
  assert.ok(
    messages
      .slice(0, generation)
      .filter(isDestinationEvent)
      .some((line) => /fingerprint\.types\.retry .*reads=32 readConcurrency=4/.test(line)),
  );
  assert.ok(
    messages
      .slice(generation + 1)
      .filter(isDestinationEvent)
      .some((line) => /fingerprint\.types\.miss .*fresh=true .*reads=32/.test(line)),
  );
});

test("an exclusive retry ties the producer ZIP revision to the opened archive", async (t) => {
  for (const rollover of ["first read", "retry read", "unchanged"] as const) {
    await t.test(rollover, async (t) => {
      const f = fixture(t);
      const producer = f.app("producer", 4501);
      const consumer = f.app("consumer", 4502, { consumeTypes: true, remotes: [remote(producer)] });
      const output = path.join(producer.folder, "dist");
      const older = path.join(producer.folder, "older");
      const selected = path.join(producer.folder, "selected");
      const zipPath = path.join(output, "@mf-types.zip");
      const archive = writeZip(path.join(selected, "@mf-types.zip"), "selected types");
      writeZip(path.join(older, "@mf-types.zip"), "older types");
      fs.symlinkSync(rollover === "first read" ? older : selected, output, "junction");
      const selectOutput = (folder: string) => {
        fs.unlinkSync(output);
        fs.symlinkSync(folder, output, "junction");
      };
      const attempts: boolean[] = [];
      let reads = 0;
      const open = fs.promises.open;
      const openArchive = t.mock.method(
        fs.promises,
        "open",
        async (...args: Parameters<typeof open>) => {
          if (args[0] !== zipPath) return open(...args);
          reads++;
          if (rollover !== (attempts.length ? "retry read" : "first read")) return open(...args);
          selectOutput(selected);
          try {
            return await open(...args);
          } finally {
            selectOutput(older);
          }
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        openArchive.mock.restore();
        syncBuiltinESMExports();
      });
      const result = await rebuildAllTypes(
        f.context([producer, consumer], { buildConcurrency: 2 }),
        {
          ...unused,
          async generateLocalFederatedTypes(input) {
            if (input.name === producer.name) {
              return { ...archive, zipPath, current: false, inputsFingerprint: null };
            }
            attempts.push(input.parallel === true);
            if (input.parallel) {
              if (rollover === "retry read") selectOutput(older);
              throw new DiagnosticError("needs exclusive output", {
                stage: "generation",
                reason: "parallel-output",
              });
            }
            const generated = writeZip(
              path.join(consumer.folder, "dist/@mf-types.zip"),
              "consumer",
            );
            return { ...generated, current: false, inputsFingerprint: null };
          },
        },
      );
      assert.equal(fs.readFileSync(typeFile(consumer, producer.name), "utf8"), "selected types");
      if (rollover === "unchanged") {
        assert.equal(reads, 1);
        assert.deepEqual(attempts, [true, false]);
        assert.deepEqual(result.rebuilt, [producer.name, consumer.name]);
        assert.deepEqual(result.failed, []);
      } else {
        assert.equal(reads, 2);
        assert.deepEqual(attempts, [true]);
        assert.deepEqual(result.rebuilt, [producer.name]);
        assert.deepEqual(result.failed, [
          {
            app: consumer.name,
            reason: "unzip: local ZIP changed while waiting for exclusive generation",
          },
        ]);
      }
    });
  }
});

test("a generator with unverified output retries exclusively", async (t) => {
  const f = fixture(t);
  const apps = [f.app("a", 4501), f.app("b", 4502), f.app("c", 4503)];
  const attempts: string[] = [];
  const progress: number[] = [];
  let markRetryQueued!: () => void;
  const retryQueued = new Promise<void>((resolve) => (markRetryQueued = resolve));
  let aStatus: RebuildAppStatus | undefined;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let active = 0;
  const context = f.context(apps, {
    buildConcurrency: 2,
    progress: (_, index) => progress.push(index),
    async fingerprintInputs(app) {
      if (app.name === "a") now += 10;
      return app.name;
    },
    status(updates) {
      for (const update of updates) {
        if (update.app !== "a") continue;
        if (aStatus?.status === "running" && update.status === "queued") markRetryQueued();
        aStatus = update;
      }
    },
  });
  const result = await rebuildAllTypes(context, {
    ...unused,
    async generateLocalFederatedTypes(input, _, onFailureTimings) {
      const { name, appDir, parallel } = input;
      attempts.push(`${name}:${!!parallel}`);
      if (name === "a" && parallel) {
        now += 5_000;
        onFailureTimings?.({
          prepareMs: 1_000,
          inputsMs: 4_000,
          compileMs: 0,
          zipMs: 0,
          queueMs: 0,
          processMs: 5_000,
        });
        throw new DiagnosticError("needs exclusive output", {
          stage: "generation",
          reason: "parallel-output",
        });
      }
      if (!parallel) assert.equal(active, 0);
      active++;
      try {
        if (name === "b") {
          await retryQueued;
          now += 7_000;
        }
        await delay(10);
        const archive = await mockGeneration(() =>
          writeZip(path.join(appDir, "dist/@mf-types.zip"), name),
        )(input);
        if (name !== "a") return archive;
        now += 1_000;
        return {
          ...archive,
          timings: {
            prepareMs: 200,
            inputsMs: 300,
            compileMs: 400,
            zipMs: 100,
            queueMs: 0,
            processMs: 1_000,
          },
        };
      } finally {
        active--;
      }
    },
  });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.rebuilt.sort(), ["a", "b", "c"]);
  assert.deepEqual(progress, [0, 1, 2]);
  assert.deepEqual(
    attempts.filter((name) => name.startsWith("a:")),
    ["a:true", "a:false"],
  );
  assert.equal(aStatus?.status, "rebuilt");
  assert.deepEqual(aStatus?.timings, {
    totalMs: 6_030,
    prepareMs: 1_220,
    dependencyTypesMs: 0,
    inputsMs: 4_300,
    compileMs: 400,
    zipMs: 100,
    verifyMs: 10,
  });
});

test("cancelling while waiting for an exclusive build keeps the first attempt timings", async (t) => {
  const f = fixture(t);
  const retry = f.app("retry", 4501);
  const independent = f.app("independent", 4502);
  const controller = new AbortController();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let retryStatus: RebuildAppStatus | undefined;
  const context = f.context([retry, independent], {
    buildConcurrency: 2,
    signal: controller.signal,
    status(updates) {
      for (const update of updates) {
        if (update.app !== retry.name) continue;
        if (retryStatus?.status === "running" && update.status === "queued") controller.abort();
        retryStatus = update;
      }
    },
  });
  const generate = mockGeneration((appDir) =>
    writeZip(path.join(appDir, "dist/@mf-types.zip"), path.basename(appDir)),
  );
  const result = await rebuildAllTypes(context, {
    ...unused,
    async generateLocalFederatedTypes(input, _, onFailureTimings) {
      if (input.name !== retry.name) return generate(input);
      assert.equal(input.parallel, true);
      now += 5_000;
      onFailureTimings?.({
        prepareMs: 1_000,
        inputsMs: 4_000,
        compileMs: 0,
        zipMs: 0,
        queueMs: 0,
        processMs: 5_000,
      });
      throw new DiagnosticError("needs exclusive output", {
        stage: "generation",
        reason: "parallel-output",
      });
    },
  });
  assert.deepEqual(result.failed, []);
  assert.equal(controller.signal.aborted, true);
  assert.equal(retryStatus?.status, "queued");
  assert.deepEqual(retryStatus?.timings, {
    totalMs: 5_000,
    prepareMs: 1_000,
    dependencyTypesMs: 0,
    inputsMs: 4_000,
    compileMs: 0,
    zipMs: 0,
    verifyMs: 0,
  });
});

test("resetting or disabling the build cache regenerates archives for subsequent reuse", async (t) => {
  const initialBuild = Date.UTC(2025, 0, 5, 10, 0);
  const forcedBuild = Date.UTC(2025, 0, 6, 11, 0);
  let now = initialBuild;
  t.mock.method(Date, "now", () => now);
  const f = fixture(t);
  const first = f.app("first", 4501);
  const second = f.app("second", 4502);
  const viewer = f.app("viewer", 4503, {
    generateTypes: false,
    consumeTypes: true,
    remotes: [remote(first)],
  });
  const statuses = new Map<string, RebuildAppStatus>();
  const archiveEvents: string[] = [];
  const context = f.context([viewer, first, second], {
    buildConcurrency: 2,
    log: createLogger({
      enabled: () => true,
      write(level, line) {
        if (level === "debug" && line.startsWith("types.rebuild.all.archive app=first "))
          archiveEvents.push(line);
      },
    }),
    status(updates) {
      for (const update of updates) statuses.set(update.app, update);
    },
  });
  const generators = [first.name, second.name];
  const io = {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) =>
      writeZip(path.join(appDir, "dist/@mf-types.zip"), path.basename(appDir)),
    ),
  };
  assert.deepEqual((await rebuildAllTypes(context, io)).rebuilt.sort(), generators);
  assert.equal(statuses.get(viewer.name)?.status, "installed");
  assert.equal(statuses.get(first.name)?.builtAt, initialBuild);
  assert.equal(statuses.get(first.name)?.reusedAt, undefined);
  assert.equal(statuses.get(first.name)?.cacheReason, "no-confirmation");
  const legacy = f.confirmations.snapshot();
  const tsconfigFingerprint = f.confirmations.generation(first.name)?.tsconfigFingerprint;
  assert.equal(typeof tsconfigFingerprint, "string");
  for (const record of legacy.generations) delete record.tsconfigFingerprint;
  const resumed = {
    ...context,
    confirmations: createConfirmationStore(legacy),
  };
  now = forcedBuild;
  assert.deepEqual((await rebuildAllTypes(resumed, io)).current.sort(), generators);
  assert.equal(
    resumed.confirmations.generation(first.name)?.tsconfigFingerprint,
    tsconfigFingerprint,
  );
  assert.deepEqual(
    new Map([...statuses].map(([app, { status }]) => [app, status])),
    new Map([
      [first.name, "cached"],
      [second.name, "cached"],
      [viewer.name, "current"],
    ]),
  );
  assert.equal(statuses.get(first.name)?.builtAt, initialBuild);
  assert.equal(statuses.get(first.name)?.reusedAt, now);
  assert.equal(resumed.confirmations.generation(first.name)?.builtAt, initialBuild);
  const zipId = resumed.confirmations.generation(first.name)?.zipHash.slice(0, 12);
  assert.ok(zipId);
  assert.deepEqual(archiveEvents, [
    `types.rebuild.all.archive app=first status=rebuilt zipId=${zipId} builtAtMs=${initialBuild}`,
    `types.rebuild.all.archive app=first status=cached zipId=${zipId} builtAtMs=${initialBuild} reusedAtMs=${now}`,
  ]);
  assert.equal(statuses.get(first.name)?.cacheReason, "cache-hit");
  assert.equal(statuses.get(viewer.name)?.builtAt, undefined);
  assert.equal(statuses.get(viewer.name)?.cacheReason, undefined);
  const beforeReset = resumed.confirmations.snapshot();
  const zipPath = resumed.confirmations.generation(first.name)?.zipPath;
  assert.ok(zipPath);
  const zipBytes = fs.readFileSync(zipPath);
  let saved: Parameters<typeof createConfirmationStore>[0];
  assert.equal(
    await resumed.confirmations.resetBuildCache((snapshot) => {
      saved = snapshot;
    }),
    2,
  );
  assert.deepEqual(saved?.installs, beforeReset.installs);
  assert.deepEqual(fs.readFileSync(zipPath), zipBytes);
  const reset = { ...resumed, confirmations: createConfirmationStore(saved) };
  assert.deepEqual((await rebuildAllTypes(reset, io)).rebuilt.sort(), generators);
  assert.equal(statuses.get(first.name)?.cacheReason, "no-confirmation");
  assert.deepEqual((await rebuildAllTypes(reset, io)).current.sort(), generators);
  assert.equal(statuses.get(first.name)?.cacheReason, "cache-hit");
  const uncached = await rebuildAllTypes({ ...resumed, useBuildCache: false }, io);
  assert.deepEqual(uncached.rebuilt.sort(), generators);
  assert.deepEqual(uncached.current, []);
  assert.equal(statuses.get(first.name)?.builtAt, forcedBuild);
  assert.equal(statuses.get(first.name)?.cacheReason, "cache-disabled");
  assert.deepEqual((await rebuildAllTypes(resumed, io)).current.sort(), generators);
  assert.equal(statuses.get(first.name)?.builtAt, forcedBuild);
});

test("changing ZIP metadata keeps a dependent's cache and updates its archive confirmation", async (t) => {
  const f = fixture(t);
  const shared = f.app("shared", 4501);
  const consumer = f.app("consumer", 4502, { consumeTypes: true, remotes: [remote(shared)] });
  fs.writeFileSync(
    path.join(path.dirname(shared.folder), "node_modules/adm-zip/index.js"),
    `
    const fs = require("node:fs"), path = require("node:path");
    module.exports = class {
      constructor(bytes) {
        const start = 30 + bytes.readUInt16LE(26);
        this.content = bytes.subarray(start, start + bytes.readUInt32LE(18));
      }
      getEntries() { return [{ entryName: "index.d.ts", isDirectory: false }]; }
      extractAllTo(dir) { fs.writeFileSync(path.join(dir, "index.d.ts"), this.content); }
    };
  `,
  );
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, text) => messages.push(text) });
  const context = f.context([shared, consumer], { buildConcurrency: 2, log });
  let stamp = 0;
  const io = {
    ...unused,
    generateLocalFederatedTypes: (input: LocalGenerationInput) =>
      rebuildLocalArchive(
        input,
        path.join(input.appDir, "dist/@mf-types.zip"),
        { config: "", files: [] },
        async () => {
          const zipPath = path.join(input.appDir, "dist/@mf-types.zip");
          const bytes = zipFixture([
            { file: "index.d.ts", text: "export declare const value: string;" },
          ]);
          bytes.writeUInt16LE(++stamp, 10);
          fs.mkdirSync(path.dirname(zipPath), { recursive: true });
          fs.writeFileSync(zipPath, bytes);
          return { zipPath, zipHash: createHash("sha256").update(bytes).digest("hex") };
        },
      ),
  };
  assert.deepEqual((await rebuildAllTypes(context, io)).rebuilt, ["shared", "consumer"]);
  const firstInstall =
    messages.find((line) => line.startsWith("types.rebuild.local-dependency.profile")) ?? "";
  assert.match(
    firstInstall,
    /app=consumer .*changed=true failed=false durationMs=\d+ .*archiveWriteMs=\d+/,
  );
  assert.doesNotMatch(firstInstall, /zipChanged=/);
  const consumerBuiltAt = f.confirmations.generation("consumer")?.builtAt;
  assert.equal(typeof consumerBuiltAt, "number");
  const before = f.confirmations.generation("shared")?.zipHash;
  assert.deepEqual((await rebuildAllTypes({ ...context, target: "shared" }, io)).rebuilt, [
    "shared",
  ]);
  const after = f.confirmations.generation("shared")?.zipHash;
  assert.notEqual(before, after);
  const again = await rebuildAllTypes(context, io);
  assert.deepEqual(again.rebuilt, []);
  assert.deepEqual(again.current, ["shared", "consumer"]);
  assert.deepEqual(again.installed, []);
  assert.equal(f.confirmations.generation("consumer")?.builtDependencyHashes.shared, after);
  const cachedInstall = messages.find(
    (line) =>
      line.startsWith("types.rebuild.local-dependency.profile") &&
      line.includes("app=consumer ") &&
      line.includes("zipChanged=true changed=false failed=false"),
  );
  assert.ok(cachedInstall);
  for (const phase of ["zipReadMs", "installedTreeMs", "installedReadMs", "archiveCheckMs"])
    assert.match(cachedInstall, new RegExp("\\b" + phase + "=\\d+"));
  assert.equal(f.confirmations.generation("consumer")?.builtAt, consumerBuiltAt);
});

test("cancelling while a local ZIP is extracted keeps installed types and removes staging", async (t) => {
  const f = fixture(t);
  const app = f.app("consumer", 4502);
  const decoder = path.join(path.dirname(app.folder), "node_modules/adm-zip/index.js");
  const marker = path.join(app.folder, "staging-path");
  fs.writeFileSync(
    decoder,
    fs.readFileSync(decoder, "utf8").replace(
      "extractAllTo(dir) {",
      `extractAllTo(dir) {
        fs.writeFileSync(${JSON.stringify(marker)}, dir);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);`,
    ),
  );
  const installed = typeFile(app, "library");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, "keep");
  const archive = writeZip(path.join(app.folder, "fixture.zip"), "keep");
  const controller = new AbortController();
  const cancelled = new Error("cancelled by test");
  const pending = installLocalTypesArchive({
    ...archive,
    expectedZipHash: archive.zipHash,
    appDir: app.folder,
    destination: path.dirname(installed),
    signal: controller.signal,
  });
  const outcome = pending.catch((error: unknown) => error);
  try {
    for (let attempt = 0; attempt < 300 && !fs.existsSync(marker); attempt++) await delay(10);
    assert.ok(fs.existsSync(marker), "the decoder should start before cancellation");
    const staging = fs.readFileSync(marker, "utf8");
    controller.abort(cancelled);
    assert.equal(await outcome, cancelled);
    assert.equal(fs.existsSync(staging), false);
    assert.equal(fs.readFileSync(installed, "utf8"), "keep");
  } finally {
    controller.abort(cancelled);
    await outcome;
  }
});

test("a local ZIP is extracted once and backup cleanup errors keep the successful install", async (t) => {
  const f = fixture(t);
  const app = f.app("consumer", 4502);
  const decoder = path.join(path.dirname(app.folder), "node_modules/adm-zip/index.js");
  const marker = path.join(app.folder, "extractions");
  fs.writeFileSync(
    decoder,
    fs
      .readFileSync(decoder, "utf8")
      .replace(
        "extractAllTo(dir) {",
        `extractAllTo(dir) { fs.appendFileSync(${JSON.stringify(marker)}, "x");`,
      ),
  );
  const installed = typeFile(app, "library");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, "previous");
  const archive = writeZip(path.join(app.folder, "fixture.zip"), "new");
  const remove = fs.promises.rm;
  const cleanup = t.mock.method(
    fs.promises,
    "rm",
    (folder: fs.PathLike, options?: fs.RmOptions) => {
      if (path.basename(String(folder)).startsWith("library.backup-"))
        throw Object.assign(new Error("backup is busy"), { code: "EBUSY" });
      return remove(folder, options);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    cleanup.mock.restore();
    syncBuiltinESMExports();
  });
  const messages: string[] = [];
  const result = await installLocalTypesArchive({
    ...archive,
    expectedZipHash: archive.zipHash,
    appDir: app.folder,
    destination: path.dirname(installed),
    log: createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) }),
  });
  assert.equal(result.changed, true);
  assert.equal(result.filesFingerprint, treeFingerprint(path.dirname(installed)));
  assert.equal(fs.readFileSync(installed, "utf8"), "new");
  assert.equal(fs.readFileSync(marker, "utf8"), "x");
  assert.ok(
    messages.some((line) => /types\.install\.cleanup\.failed .*library\.backup-/.test(line)),
  );
});

test("the first local ZIP install extracts beside its destination", async (t) => {
  const f = fixture(t);
  const app = f.app("consumer", 4502);
  const installed = typeFile(app, "library");
  const destination = path.dirname(installed);
  const decoder = path.join(path.dirname(app.folder), "node_modules/adm-zip/index.js");
  const marker = path.join(app.folder, "staging-path");
  fs.writeFileSync(
    decoder,
    fs
      .readFileSync(decoder, "utf8")
      .replace(
        "extractAllTo(dir) {",
        `extractAllTo(dir) { fs.writeFileSync(${JSON.stringify(marker)}, dir);`,
      ),
  );
  const archive = writeZip(path.join(app.folder, "fixture.zip"), "new");
  const result = await installLocalTypesArchive({
    ...archive,
    expectedZipHash: archive.zipHash,
    appDir: app.folder,
    destination,
  });
  const staging = fs.readFileSync(marker, "utf8");
  assert.equal(path.dirname(staging), fs.realpathSync.native(path.dirname(destination)));
  assert.equal(fs.existsSync(staging), false);
  assert.equal(result.filesFingerprint, treeFingerprint(destination));
  assert.equal(fs.readFileSync(installed, "utf8"), "new");
});

test("a read-only destination can confirm a matching local ZIP", async (t) => {
  for (const code of ["EACCES", "EROFS"]) {
    await t.test(code, async (t) => {
      const f = fixture(t);
      const app = f.app("consumer", 4502);
      const installed = typeFile(app, "library");
      const destination = path.dirname(installed);
      fs.mkdirSync(destination, { recursive: true });
      fs.writeFileSync(installed, "keep");
      preloadEvidenceWorker(
        t,
        `
import fs from "node:fs";
let elapsed = 0;
const target = ${JSON.stringify(fs.realpathSync.native(installed))};
Object.defineProperty(performance, "now", { value: () => elapsed });
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const bytes = read(file, ...args);
  if (file === target) elapsed += elapsed === 0 ? 100 : 1200;
  return bytes;
};
`,
      );
      const denied = Object.assign(new Error("types parent is read-only"), { code });
      const mkdtempSync = fs.mkdtempSync;
      t.mock.method(fs, "mkdtempSync", (prefix: string) => {
        if (path.basename(prefix) === ".install-") throw denied;
        return mkdtempSync(prefix);
      });
      const zipPath = path.join(app.folder, "fixture.zip");
      const messages: string[] = [];
      const log = createLogger({
        enabled: () => true,
        write: (_level, line) => messages.push(line),
      });
      const install = (text: string, timings: LocalTypesInstallTimings) => {
        const bytes = zipFixture([{ file: "index.d.ts", text }]);
        fs.writeFileSync(zipPath, bytes);
        return installLocalTypesArchive({
          appDir: app.folder,
          destination,
          zipPath,
          expectedZipHash: createHash("sha256").update(bytes).digest("hex"),
          captureZipRevision: true,
          log,
          timings,
        });
      };
      const timings: LocalTypesInstallTimings = {};
      const matched = await install("keep", timings);
      assert.equal(matched.changed, false);
      assert.equal(matched.filesFingerprint, treeFingerprint(destination));
      const readTimes = messages
        .filter((line) => /fingerprint\.types\.miss .*reads=1/.test(line))
        .map((line) => Number(/readMs=(\d+)/.exec(line)?.[1]));
      assert.deepEqual(readTimes, [100, 1200]);
      assert.equal(timings.installedReadMs, 1300);
      await assert.rejects(install("different", {}), (error) => error === denied);
      assert.equal(fs.readFileSync(installed, "utf8"), "keep");
    });
  }
});

test("a failed read-only ZIP comparison counts completed and failed file reads", async (t) => {
  const f = fixture(t);
  const app = f.app("consumer", 4502);
  const installed = typeFile(app, "library");
  const destination = path.dirname(installed);
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(installed, "keep");
  fs.writeFileSync(path.join(destination, "extra.d.ts"), "extra");
  preloadEvidenceWorker(
    t,
    `
import fs from "node:fs";
import path from "node:path";
let elapsed = 0;
let reads = 0;
const destination = ${JSON.stringify(fs.realpathSync.native(destination))};
Object.defineProperty(performance, "now", { value: () => elapsed });
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (typeof file === "string" && path.dirname(file) === destination) {
    reads += 1;
    elapsed += reads <= 2 ? 100 : 600;
    if (reads === 4) throw Object.assign(new Error("installed file read failed"), { code: "EIO" });
  }
  return read(file, ...args);
};
`,
  );
  const denied = Object.assign(new Error("types parent is read-only"), { code: "EROFS" });
  const mkdtempSync = fs.mkdtempSync;
  t.mock.method(fs, "mkdtempSync", (prefix: string) => {
    if (path.basename(prefix) === ".install-") throw denied;
    return mkdtempSync(prefix);
  });
  const zipPath = path.join(app.folder, "fixture.zip");
  const bytes = zipFixture([
    { file: "index.d.ts", text: "keep" },
    { file: "extra.d.ts", text: "extra" },
  ]);
  fs.writeFileSync(zipPath, bytes);
  const timings: LocalTypesInstallTimings = {};
  await assert.rejects(
    installLocalTypesArchive({
      zipPath,
      expectedZipHash: createHash("sha256").update(bytes).digest("hex"),
      appDir: app.folder,
      destination,
      captureZipRevision: true,
      timings,
    }),
    (error) => error === denied,
  );
  assert.equal(timings.installedReadMs, 1400);
});

test("read-only consumers reuse the same local ZIP index for filesystem aliases", async (t) => {
  const f = fixture(t);
  const first = f.app("first", 4501);
  const second = f.app("second", 4502);
  const text = "type Value = string;";
  const { zipPath, zipHash } = writeRemoteZip(path.join(first.folder, "shared.zip"), text);
  const writable = f.app("writable", 4503);
  const writableFile = typeFile(writable, "shared");
  fs.mkdirSync(path.dirname(writableFile), { recursive: true });
  fs.writeFileSync(writableFile, text);
  const decoder = path.join(path.dirname(first.folder), "node_modules/adm-zip/index.js");
  fs.writeFileSync(
    decoder,
    fs.readFileSync(decoder, "utf8").replace("bytes.subarray(4)", JSON.stringify(text)),
  );
  const writableParent = fs.realpathSync.native(path.dirname(path.dirname(writableFile)));
  const targets = [first, second].map((app) => {
    const destination = path.dirname(typeFile(app, "shared"));
    fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, "INDEX.d.ts"), text);
    return { appDir: app.folder, destination };
  });
  const denied = Object.assign(new Error("types parent is read-only"), { code: "EROFS" });
  const mkdtemp = fs.mkdtempSync;
  const stage = t.mock.method(fs, "mkdtempSync", (prefix: string) => {
    if (path.basename(prefix) === ".install-" && path.dirname(prefix) !== writableParent)
      throw denied;
    return mkdtemp(prefix);
  });
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  for (const staleConfirmations of [1, 2]) {
    messages.length = 0;
    const install = createLocalTypesInstallBatch();
    const outcomes = await Promise.allSettled(
      targets.map((target, i) =>
        install(
          {
            ...target,
            zipPath,
            expectedZipHash: zipHash,
            confirmedFilesFingerprint:
              i >= targets.length - staleConfirmations ? "previous-fingerprint" : undefined,
            log,
          },
          true,
        ),
      ),
    );
    for (const [i, { destination }] of targets.entries()) {
      const outcome = outcomes[i];
      if (fs.existsSync(path.join(destination, "index.d.ts"))) {
        assert.equal(outcome.status, "fulfilled");
        assert.equal(outcome.value.changed, false);
        assert.equal(outcome.value.filesFingerprint, treeFingerprint(destination));
      } else {
        assert.deepEqual(outcome, { status: "rejected", reason: denied });
      }
    }
    assert.equal(messages.filter((line) => line.includes("task=archive-comparison")).length, 1);
    assert.equal(
      (
        await install(
          {
            appDir: writable.folder,
            destination: path.dirname(writableFile),
            zipPath,
            expectedZipHash: zipHash,
            log,
          },
          true,
        )
      ).changed,
      false,
    );
  }
  assert.equal(
    stage.mock.calls.filter(({ arguments: [prefix] }) => path.dirname(prefix) === writableParent)
      .length,
    2,
  );

  messages.length = 0;
  const indexed = await indexComparisonArchive(fs.readFileSync(zipPath), true);
  const install = createLocalTypesInstallBatch();
  const outcomes = await Promise.allSettled(
    targets.map((target) =>
      install({ ...target, zipPath, expectedZipHash: zipHash, log }, true, {
        appDir: first.folder,
        archiveIndex: {
          fileCount: indexed.fileCount,
          contentHash: indexed.contentHash,
          entryIndex: Buffer.from(indexed.entryIndex).toString("base64"),
        },
      }),
    ),
  );
  for (const [i, { destination }] of targets.entries()) {
    const outcome = outcomes[i];
    if (fs.existsSync(path.join(destination, "index.d.ts"))) {
      assert.equal(outcome.status, "fulfilled");
      assert.equal(outcome.value.changed, false);
      assert.equal(outcome.value.filesFingerprint, treeFingerprint(destination));
    } else {
      assert.deepEqual(outcome, { status: "rejected", reason: denied });
    }
  }
  assert.equal(messages.filter((line) => line.includes("task=installed")).length, targets.length);
  assert.equal(messages.filter((line) => line.includes("task=archive-comparison")).length, 0);
});

test("the local ZIP worker rejects replaced staging before extraction", async (t) => {
  const f = fixture(t);
  const app = f.app("consumer", 4502);
  const installed = typeFile(app, "library");
  const destination = path.dirname(installed);
  const parent = path.dirname(destination);
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(installed, "keep");
  const decoder = path.join(path.dirname(app.folder), "node_modules/adm-zip/index.js");
  fs.writeFileSync(
    decoder,
    fs.readFileSync(decoder, "utf8").replace(
      "getEntries() {",
      `getEntries() {
        const parent = ${JSON.stringify(parent)};
        const staging = path.join(parent, fs.readdirSync(parent).find(name => name.startsWith(".install-")));
        fs.renameSync(staging, path.join(parent, "original-staging"));
        fs.mkdirSync(staging);
        fs.writeFileSync(path.join(staging, "unrelated.d.ts"), "keep");`,
    ),
  );
  const archive = writeZip(path.join(app.folder, "fixture.zip"), "new");
  await assert.rejects(
    installLocalTypesArchive({
      ...archive,
      expectedZipHash: archive.zipHash,
      appDir: app.folder,
      destination,
    }),
    (error) => safeError(error).reason === "path-escape",
  );
  const staging = fs.readdirSync(parent).find((name) => name.startsWith(".install-"));
  assert.ok(staging);
  assert.deepEqual(fs.readdirSync(path.join(parent, staging)), ["unrelated.d.ts"]);
  assert.equal(fs.readFileSync(installed, "utf8"), "keep");
});

test("a failed local dependency install logs phases reached before the error", async (t) => {
  const f = fixture(t);
  const shared = f.app("shared", 4501);
  const consumer = f.app("consumer", 4502, { consumeTypes: true, remotes: [remote(shared)] });
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  const report = await rebuildAllTypes(f.context([shared, consumer], { log }), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => ({
      ...writeZip(path.join(appDir, "dist", "@mf-types.zip"), "types"),
      zipHash: "unexpected",
    })),
  });
  assert.equal(report.failed[0]?.app, consumer.name);
  assert.match(report.failed[0]?.reason ?? "", /local ZIP changed/);
  const line =
    messages.find((line) => line.startsWith("types.rebuild.local-dependency.profile")) ?? "";
  assert.match(line, /app=consumer .*failed=true durationMs=\d+ zipReadMs=\d+$/);
});

test("incremental generation fingerprints staged inputs and preserves published types on failure", async (t) => {
  if (!canInspectExistingOutputMetadata()) {
    t.skip("Staging existing outputs requires readable ACL and extended attributes");
    return;
  }
  const f = fixture(t);
  const app = f.app("cache-clean-output", 4511);
  const file = path.join(app.folder, "rsbuild.config.cjs");
  app.configFile = file;
  fs.writeFileSync(
    file,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "cache-clean-output", exposes: { ".": "./index.ts" },
  dts: { generateTypes: { generateAPITypes: true, typesFolder: "previous-api" } }
})] };`,
  );
  fs.writeFileSync(
    path.join(app.folder, "tsconfig.json"),
    '{"compilerOptions":{"module":"Node16","moduleResolution":"Node16","incremental":true,"typeRoots":["../fixture-types"],"types":["fixture-contract"]},"files":["index.ts"]}',
  );
  const ambient = path.join(path.dirname(app.folder), "fixture-types/fixture-contract/index.d.ts");
  fs.mkdirSync(path.dirname(ambient), { recursive: true });
  fs.writeFileSync(ambient, 'declare type Fixture = "initial";');
  const obsolete = path.join(app.folder, "obsolete.ts");
  fs.writeFileSync(obsolete, "export type Old = string;");
  const hoistedPackage = path.join(path.dirname(app.folder), "node_modules/fixture-resolved");
  fs.mkdirSync(hoistedPackage, { recursive: true });
  fs.writeFileSync(
    path.join(hoistedPackage, "index.d.ts"),
    'export declare const revision: "ancestor";',
  );
  const coreCalls = path.join(path.dirname(app.folder), "core-emits");
  const emit = `
const path = require("node:path");
const { typesFolder = "@mf-types", tsConfigPath } = dtsManagerOptions.remote;
if (fs.existsSync("block-build")) {
  fs.writeFileSync("compiler-started", "");
  await new Promise(resolve => setTimeout(resolve, 30000));
}
const types = path.join("dist", typesFolder, "compiled-types");
if (tsConfigPath && JSON.parse(fs.readFileSync(tsConfigPath)).compilerOptions.tsBuildInfoFile) {
  fs.writeFileSync(JSON.parse(fs.readFileSync(tsConfigPath)).compilerOptions.tsBuildInfoFile, "build info");
}
fs.mkdirSync(types, { recursive: true });
fs.writeFileSync(path.join(types, "index.d.ts"), "export {};");
if (fs.existsSync("obsolete.ts")) fs.writeFileSync(path.join(types, "obsolete.d.ts"), "export type Old = string;");
fs.writeFileSync(path.join("dist", typesFolder + ".zip"), Buffer.concat([
  Buffer.from([80, 75, 3, 4]), Buffer.from(fs.readdirSync(types).sort().join("\\n")),
  fs.readFileSync("../fixture-types/fixture-contract/index.d.ts")
]));
if (!fs.existsSync("skip-api-write")) {
  fs.writeFileSync(path.join("dist", typesFolder + ".d.ts"), fs.readFileSync("index.ts"));
}
if (fs.existsSync("retain-types")) {
  const flag = " --tsBuildInfoFile ";
  const compiler = dtsManagerOptions.remote.compilerInstance;
  const buildInfo = JSON.parse(compiler.slice(compiler.indexOf(flag) + flag.length));
  fs.writeFileSync(buildInfo, "direct incremental state");
  fs.writeFileSync("direct-build-info-path", buildInfo);
} else fs.rmSync(path.dirname(types), { recursive: true, force: true });
if (fs.existsSync("change-source")) fs.writeFileSync("index.ts", "export type EditedDuringEmit = true;");
if (fs.existsSync("change-external-types")) fs.writeFileSync("../fixture-types/fixture-contract/index.d.ts", 'declare type Fixture = "edited during emit";');
if (fs.existsSync("shadow-package")) {
  fs.mkdirSync("node_modules/fixture-resolved", { recursive: true });
  fs.writeFileSync("node_modules/fixture-resolved/index.d.ts", 'export declare const revision: "local";');
}
if (fs.existsSync("fail-build")) {
  const project = path.resolve("node_modules/.federation/tsconfig.0123456789abcdef0123456789abcdef.json");
  fs.writeFileSync(project, JSON.stringify({ extends: tsConfigPath, compilerOptions: { outDir: types } }));
  throw new Error("fixture compiler failed #TYPE-001\\nargs: " + JSON.stringify({ cmd: "tsc --project " + JSON.stringify(project) }));
}
`;
  installGeneratorFixture(app.folder, 'throw new Error("Expected the DTS core generator");');
  fs.appendFileSync(
    path.join(app.folder, "node_modules/@module-federation/dts-plugin/core.js"),
    `
const fs = require("node:fs");
exports.generateTypes = async dtsManagerOptions => {
  fs.appendFileSync(${JSON.stringify(coreCalls)}, "emit\\n");
  ${emit}
};
const readConfig = exports.retrieveRemoteConfig;
exports.retrieveRemoteConfig = options => {
  const result = readConfig(options);
  const file = options.tsConfigPath ?? result.tsConfig.extends;
  result.tsConfig.extends = file;
  if (options.tsConfigPath) result.tsConfig.compilerOptions = JSON.parse(fs.readFileSync(file)).compilerOptions;
  if (fs.existsSync("retain-types")) result.remoteOptions = { ...options, deleteTypesFolder: false };
  return result;
};
exports.retrieveTypesAssetsInfo = options => {
  const base = path.join(options.context, "dist", options.typesFolder ?? "@mf-types");
  return { zipTypesPath: base + ".zip", apiTypesPath: base + ".d.ts" };
};
exports.retrieveMfTypesPath = (_config, options) => path.join(options.context, "dist", options.typesFolder);
`,
  );
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, text) => messages.push(text) });
  const context = f.context([app], { log });
  const dist = path.join(app.folder, "dist");
  const zip = path.join(dist, "previous-api.zip");
  const api = path.join(dist, "previous-api.d.ts");
  assert.deepEqual((await rebuildAllTypes(context)).rebuilt, [app.name]);
  const timing = messages.find((line) => line.startsWith("types.rebuild.all.app")) ?? "";
  assert.match(timing, /inputCompilerMs=[1-9]\d* inputHashMs=\d+/);
  assert.match(timing, /workerStartupMs=[1-9]\d* workerExitMs=\d+ outputCleanupMs=\d+/);
  assert.match(timing, /zipPrepareMs=\d+ zipPublishMs=\d+/);
  assert.match(fs.readFileSync(zip, "utf8"), /obsolete\.d\.ts/);
  assert.equal(fs.readFileSync(coreCalls, "utf8"), "emit\n");
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);
  assert.equal(fs.readFileSync(coreCalls, "utf8"), "emit\n");
  fs.writeFileSync(ambient, 'declare type Fixture = "changed";');
  assert.deepEqual((await rebuildAllTypes(context)).rebuilt, [app.name]);
  assert.match(fs.readFileSync(zip, "utf8"), /Fixture = "changed"/);
  fs.unlinkSync(obsolete);
  fs.writeFileSync(path.join(app.folder, "index.ts"), "export type Active = string;");
  assert.deepEqual((await rebuildAllTypes(context)).rebuilt, [app.name]);
  const previousZip = fs.readFileSync(zip);
  const previousApi = fs.readFileSync(api);
  assert.equal(previousApi.toString(), "export type Active = string;");
  assert.doesNotMatch(previousZip.toString(), /obsolete\.d\.ts/);
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);
  for (const invalidateApi of [
    () => fs.unlinkSync(api),
    () => fs.writeFileSync(api, "export type Stale = true;"),
  ]) {
    invalidateApi();
    const hit = await rebuildAllTypes(context);
    assert.deepEqual(hit.current, [app.name]);
    const rebuilt = await rebuildAllTypes({
      ...context,
      useBuildCache: false,
      confirmations: createConfirmationStore(f.confirmations.snapshot()),
    });
    assert.deepEqual(rebuilt.failed, []);
    assert.deepEqual(rebuilt.rebuilt, [app.name]);
    assert.deepEqual(fs.readFileSync(api), previousApi);
  }
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);

  const tsconfig = path.join(app.folder, "tsconfig.json");
  const originalTsconfig = fs.readFileSync(tsconfig, "utf8");
  const source = path.join(app.folder, "index.ts");
  const originalSource = fs.readFileSync(source);
  const recoveryLink = path.join(app.folder, "pending-api-recovery.d.ts");
  const linkedRetry = {
    appDir: app.folder,
    name: app.name,
    configFile: file,
    envMode: "development",
    workspaceFingerprint: "linked-api-retry",
  };
  fs.linkSync(api, recoveryLink);
  try {
    fs.writeFileSync(source, "export type ChangedWhileLinked = true;");
    await assert.rejects(
      generateLocalFederatedTypes(linkedRetry, undefined, undefined, undefined, async () => {
        throw new Error("fixture rejected publication");
      }),
      /fixture rejected publication/,
    );
    fs.writeFileSync(
      tsconfig,
      originalTsconfig.replace('"incremental":true', '"incremental":false'),
    );
    await assert.rejects(
      generateLocalFederatedTypes(linkedRetry),
      /declaration has multiple hard links/,
    );
    assert.deepEqual(fs.readFileSync(zip), previousZip);
    assert.deepEqual(fs.readFileSync(api), previousApi);
    assert.deepEqual(fs.readFileSync(recoveryLink), previousApi);
  } finally {
    fs.unlinkSync(recoveryLink);
    fs.writeFileSync(tsconfig, originalTsconfig);
    fs.writeFileSync(source, originalSource);
  }
  let canReadAcl = process.platform === "darwin";
  if (process.platform === "linux") {
    try {
      execFileSync("getfacl", ["-c", "-n", "--", api]);
      execFileSync("getfattr", ["-d", "-m", "-", "--", api]);
      canReadAcl = true;
    } catch {
      // Without the ACL reader, removing a link is checked as a regular revision change.
    }
  }
  const editOnApiRead = path.join(app.folder, "edit-on-api-read");
  const installedExtra = path.join(app.folder, "unused-installed.d.ts");
  fs.writeFileSync(installedExtra, "export type Installed = string;");
  fs.appendFileSync(
    file,
    `
{
  const fs = require("node:fs");
  const read = fs.readFileSync;
  fs.readFileSync = (fd, ...args) => {
    if (typeof fd === "number" && fs.existsSync(${JSON.stringify(editOnApiRead)})) {
      const opened = fs.fstatSync(fd);
      const api = fs.statSync(${JSON.stringify(api)});
      if (opened.dev === api.dev && opened.ino === api.ino) {
        const target = read(${JSON.stringify(editOnApiRead)}, "utf8");
        fs.unlinkSync(${JSON.stringify(editOnApiRead)});
        fs.writeFileSync(target, "export type EditedDuringApiVerification = true;");
      }
    }
    return read(fd, ...args);
  };
  require("node:module").syncBuiltinESMExports();
}
`,
  );
  const unlinkScenarios = ["changed-bytes", "unchanged"];
  if (canReadAcl) unlinkScenarios.push("changed-source", "changed-dependency");
  if (process.platform === "darwin") unlinkScenarios.push("changed-acl", "changed-xattr");
  for (const scenario of unlinkScenarios) {
    fs.linkSync(api, recoveryLink);
    const timestamp = 1_700_000_000;
    fs.utimesSync(api, timestamp, timestamp);
    let parentChecks = 0;
    try {
      const build = generateLocalFederatedTypes(
        linkedRetry,
        undefined,
        undefined,
        undefined,
        async () => {
          parentChecks++;
          if (
            scenario === "changed-dependency" &&
            fs.readFileSync(installedExtra, "utf8") !== "export type Installed = string;"
          )
            throw new Error("Installed dependency types changed during type generation");
          if (parentChecks !== 1) return;
          fs.unlinkSync(recoveryLink);
          if (scenario === "changed-bytes") {
            const edited = Buffer.from(previousApi);
            edited[0] = 0x2f;
            fs.writeFileSync(api, edited);
            fs.utimesSync(api, timestamp, timestamp);
          } else if (scenario === "changed-source") fs.writeFileSync(editOnApiRead, source);
          else if (scenario === "changed-dependency")
            fs.writeFileSync(editOnApiRead, installedExtra);
          else if (scenario === "changed-acl")
            execFileSync("/bin/chmod", ["+a", "user:_www deny read", api]);
          else if (scenario === "changed-xattr")
            execFileSync("/usr/bin/xattr", [
              "-w",
              "com.apple.quarantine",
              "0081;00000000;Fixture;",
              api,
            ]);
        },
      );
      if (scenario === "changed-bytes") {
        await assert.rejects(build, /Types output changed during generation/);
        assert.equal(fs.readFileSync(api)[0], 0x2f);
      } else if (scenario === "changed-source") {
        await assert.rejects(build, /Compiler (inputs|resolution) changed during type generation/);
      } else if (scenario === "changed-dependency") {
        await assert.rejects(build, /Installed dependency types changed during type generation/);
        assert.equal(parentChecks, 2);
      } else if (scenario === "changed-acl") {
        await assert.rejects(build, /Types output changed during generation/);
        assert.match(execFileSync("/bin/ls", ["-le", api], { encoding: "utf8" }), /deny read/);
      } else if (scenario === "changed-xattr") {
        await assert.rejects(build, /Types output changed during generation/);
        assert.match(
          execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", api], { encoding: "utf8" }),
          /Fixture/,
        );
      } else if (canReadAcl) {
        await build;
        assert.deepEqual(fs.readFileSync(api), previousApi);
      } else await assert.rejects(build, /Types output changed during generation/);
      assert.deepEqual(fs.readFileSync(zip), previousZip);
    } finally {
      fs.rmSync(recoveryLink, { force: true });
      if (scenario === "changed-bytes") fs.writeFileSync(api, previousApi);
      if (scenario === "changed-source") {
        fs.rmSync(editOnApiRead, { force: true });
        fs.writeFileSync(source, originalSource);
      }
      if (scenario === "changed-acl") execFileSync("/bin/chmod", ["-N", api]);
      if (scenario === "changed-xattr")
        execFileSync("/usr/bin/xattr", ["-d", "com.apple.quarantine", api]);
    }
  }

  const compilerPackage = path.join(app.folder, "node_modules/typescript/package.json");
  const originalCompiler = fs.readFileSync(compilerPackage, "utf8");
  const compiler = JSON.parse(originalCompiler).bin.tsc;
  const compilerWrapper = path.join(app.folder, "fixture-compiler.cjs");
  const originalConfig = fs.readFileSync(file, "utf8");
  const changedExposes = originalConfig.replace('".": "./index.ts"', '"./renamed": "./index.ts"');
  const marker = path.join(app.folder, "change-exposes");
  const failDiscovery = path.join(app.folder, "fail-discovery");
  fs.writeFileSync(
    compilerWrapper,
    `const fs = require("node:fs");
if (process.argv.includes("--listFilesOnly") && fs.existsSync(${JSON.stringify(failDiscovery)}))
  process.exit(1);
if (process.argv.includes("--listFilesOnly") && fs.existsSync(${JSON.stringify(marker)}))
  fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(changedExposes)});
require(${JSON.stringify(compiler)});`,
  );
  fs.writeFileSync(compilerPackage, JSON.stringify({ bin: { tsc: compilerWrapper } }));
  fs.writeFileSync(failDiscovery, "");
  const unverified = await rebuildAllTypes({ ...context, useBuildCache: false });
  assert.match(unverified.failed[0]?.reason ?? "", /Could not verify compiler inputs/);
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);
  assert.deepEqual(fs.readdirSync(dist).sort(), ["previous-api.d.ts", "previous-api.zip"]);
  fs.unlinkSync(failDiscovery);
  await assert.rejects(
    generateLocalFederatedTypes(
      {
        appDir: app.folder,
        name: app.name,
        configFile: app.configFile,
        envMode: "development",
        workspaceFingerprint: "changing-exposes",
      },
      undefined,
      undefined,
      undefined,
      async () => fs.writeFileSync(marker, ""),
    ),
    /Build configuration changed during type generation/,
  );
  assert.equal(fs.readFileSync(file, "utf8"), changedExposes);
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);
  fs.unlinkSync(marker);
  fs.writeFileSync(file, originalConfig);
  fs.writeFileSync(compilerPackage, originalCompiler);

  fs.writeFileSync(path.join(app.folder, "fail-build"), "");
  fs.writeFileSync(path.join(app.folder, "index.ts"), "export type Broken = boolean;");
  const failed = await rebuildAllTypes(context);
  assert.match(failed.failed[0]?.reason ?? "", /fixture compiler failed/);
  const replay = JSON.parse(
    fs.readFileSync(
      path.join(
        app.folder,
        "node_modules/.federation/tsconfig.0123456789abcdef0123456789abcdef.json",
      ),
      "utf8",
    ),
  );
  assert.equal(replay.extends, path.join(app.folder, "tsconfig.json"));
  assert.ok(!replay.compilerOptions.outDir.includes(".mf-stage-"));
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);
  assert.deepEqual(fs.readdirSync(dist).sort(), ["previous-api.d.ts", "previous-api.zip"]);

  fs.unlinkSync(path.join(app.folder, "fail-build"));
  fs.writeFileSync(path.join(app.folder, "change-source"), "");
  const changedSources = await rebuildAllTypes(context);
  assert.match(changedSources.failed[0]?.reason ?? "", /Sources or build configuration changed/);
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);
  fs.unlinkSync(path.join(app.folder, "change-source"));

  fs.writeFileSync(
    path.join(app.folder, "index.ts"),
    'import { revision } from "fixture-resolved"; export const value = revision;',
  );
  const localPackage = path.join(app.folder, "node_modules/fixture-resolved");
  await assert.rejects(
    generateLocalFederatedTypes(
      {
        appDir: app.folder,
        name: app.name,
        configFile: app.configFile,
        envMode: "development",
        workspaceFingerprint: "parent-check-fixture",
      },
      undefined,
      undefined,
      undefined,
      async () => {
        fs.mkdirSync(localPackage, { recursive: true });
        fs.writeFileSync(
          path.join(localPackage, "index.d.ts"),
          'export declare const revision: "local";',
        );
      },
    ),
    /Compiler resolution changed during type generation/,
  );
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);
  fs.rmSync(localPackage, { recursive: true });

  fs.writeFileSync(path.join(app.folder, "shadow-package"), "");
  const changedResolution = await rebuildAllTypes(context);
  assert.match(
    changedResolution.failed[0]?.reason ?? "",
    /Compiler resolution changed during type generation/,
  );
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);
  fs.unlinkSync(path.join(app.folder, "shadow-package"));

  for (const [flag, error] of [
    ["change-source", /Sources or build configuration changed/],
    ["change-external-types", /Compiler inputs changed during type generation/],
  ] as const) {
    fs.writeFileSync(path.join(app.folder, "index.ts"), "export type ManualRebuild = true;");
    fs.writeFileSync(path.join(app.folder, flag), "");
    await assert.rejects(
      rebuildTypes(app.name, {
        apps: [app],
        book: createProbeBook(),
        confirmations: createConfirmationStore(),
        published: new Map(),
        settings: {
          "mf-dashboard.scripts.start": "dev",
          rebuildCommand: "",
          envMode: "development",
        },
        refetchCommand: () => "",
        persist() {},
        rebuilt() {},
      }),
      error,
    );
    assert.deepEqual(fs.readFileSync(zip), previousZip);
    assert.deepEqual(fs.readFileSync(api), previousApi);
    fs.unlinkSync(path.join(app.folder, flag));
  }

  const controller = new AbortController();
  await assert.rejects(
    generateLocalFederatedTypes(
      {
        appDir: app.folder,
        name: app.name,
        configFile: app.configFile,
        envMode: "development",
        workspaceFingerprint: "cancel-before-publish",
      },
      undefined,
      undefined,
      controller.signal,
      async () => controller.abort(),
    ),
    (error: unknown) => error === controller.signal.reason,
  );
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readFileSync(api), previousApi);

  const displacedApi = path.join(app.folder, "displaced-api.d.ts");
  try {
    await assert.rejects(
      generateLocalFederatedTypes(
        {
          appDir: app.folder,
          name: app.name,
          configFile: file,
          envMode: "development",
          workspaceFingerprint: "replaced-api",
        },
        undefined,
        undefined,
        undefined,
        async () => {
          fs.renameSync(api, displacedApi);
          fs.mkdirSync(api);
        },
      ),
      /Types output changed during generation/,
    );
    assert.ok(fs.lstatSync(api).isDirectory());
    assert.deepEqual(fs.readFileSync(zip), previousZip);
  } finally {
    if (fs.existsSync(displacedApi)) {
      fs.rmdirSync(api);
      fs.renameSync(displacedApi, api);
    }
  }

  const holdInputs = path.join(app.folder, "hold-inputs");
  const holdConfig = path.join(app.folder, "hold-config");
  const verifying = path.join(app.folder, "verifying");
  const editDuringBackup = path.join(app.folder, "edit-during-backup");
  fs.appendFileSync(
    file,
    `
{
  const fs = require("node:fs");
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (prefix, ...args) => {
    const directory = mkdtemp(prefix, ...args);
    if (require("node:path").basename(prefix).startsWith(".mf-output-backup-") &&
        fs.existsSync(${JSON.stringify(editDuringBackup)}))
      fs.writeFileSync(${JSON.stringify(ambient)}, 'declare type Fixture = "edited during backup";');
    return directory;
  };
  const readFile = fs.promises.readFile;
  fs.promises.readFile = async (...args) => {
    if (args[0] === ${JSON.stringify(path.join(app.folder, "index.ts"))} &&
        fs.existsSync(${JSON.stringify(holdInputs)})) {
      fs.writeFileSync(${JSON.stringify(verifying)}, "");
      while (fs.existsSync(${JSON.stringify(holdInputs)}))
        await require("node:timers/promises").setTimeout(20);
    }
    return readFile(...args);
  };
  let writeApproved = false;
  process.on("message", (message) => {
    if (message.kind === "mf-dashboard.publish-decision" && message.error === undefined)
      writeApproved = true;
  });
  const stat = fs.statSync;
  fs.statSync = (file, ...args) => {
    if (writeApproved && file === ${JSON.stringify(file)} && fs.existsSync(${JSON.stringify(holdConfig)})) {
      fs.writeFileSync(${JSON.stringify(verifying)}, "");
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (fs.existsSync(${JSON.stringify(holdConfig)})) Atomics.wait(wait, 0, 0, 20);
    }
    return stat(file, ...args);
  };
  require("node:module").syncBuiltinESMExports();
}
`,
  );
  const beforeBackup = fs.readFileSync(ambient);
  fs.writeFileSync(editDuringBackup, "");
  try {
    await assert.rejects(
      generateLocalFederatedTypes({
        appDir: app.folder,
        name: app.name,
        configFile: file,
        envMode: "development",
        workspaceFingerprint: "edited-during-backup",
      }),
      /Compiler inputs changed during type generation/,
    );
    assert.deepEqual(fs.readFileSync(zip), previousZip);
    assert.deepEqual(fs.readFileSync(api), previousApi);
  } finally {
    fs.rmSync(editDuringBackup, { force: true });
    fs.writeFileSync(ambient, beforeBackup);
  }
  const mkdir = fs.mkdirSync;
  for (const hold of [holdInputs, holdConfig]) {
    const lock = t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof mkdir>) => {
      const [dir] = args;
      if (typeof dir === "string" && path.basename(dir) === "publication")
        throw Object.assign(new Error("Cannot create publication lock in the fixture"), {
          code: "EACCES",
        });
      return mkdir(...args);
    });
    syncBuiltinESMExports();
    const duringVerification = new AbortController();
    const verification = generateLocalFederatedTypes(
      {
        appDir: app.folder,
        name: app.name,
        configFile: file,
        envMode: "development",
        workspaceFingerprint: hold,
      },
      10_000,
      undefined,
      duringVerification.signal,
      async () => fs.writeFileSync(hold, ""),
    ).catch((error: unknown) => error);
    try {
      for (let i = 0; i < 250 && !fs.existsSync(verifying); i++) {
        const status = await Promise.race([
          verification.then(() => "finished"),
          delay(20, "waiting"),
        ]);
        assert.equal(status, "waiting");
      }
      assert.ok(fs.existsSync(verifying));
      duringVerification.abort();
      assert.equal(
        await Promise.race([verification, delay(3500, "still verifying", { ref: false })]),
        duringVerification.signal.reason,
      );
    } finally {
      fs.rmSync(hold, { force: true });
      lock.mock.restore();
      syncBuiltinESMExports();
      await verification;
      fs.rmSync(verifying, { force: true });
    }
    assert.deepEqual(fs.readFileSync(zip), previousZip);
    assert.deepEqual(fs.readFileSync(api), previousApi);
    assert.deepEqual(fs.readdirSync(dist).sort(), ["previous-api.d.ts", "previous-api.zip"]);
  }

  fs.writeFileSync(path.join(app.folder, "block-build"), "");
  await assert.rejects(
    generateLocalFederatedTypes(
      {
        appDir: app.folder,
        name: app.name,
        configFile: app.configFile,
        envMode: "development",
        workspaceFingerprint: "timeout-fixture",
      },
      4000,
    ),
    /timed out/,
  );
  assert.ok(fs.existsSync(path.join(app.folder, "compiler-started")));
  assert.deepEqual(fs.readFileSync(zip), previousZip);
  assert.deepEqual(fs.readdirSync(dist).sort(), ["previous-api.d.ts", "previous-api.zip"]);

  fs.unlinkSync(path.join(app.folder, "block-build"));
  fs.writeFileSync(
    tsconfig,
    fs.readFileSync(tsconfig, "utf8").replace('"incremental":true', '"incremental":false'),
  );
  const built = await rebuildAllTypes(context);
  assert.deepEqual(built.failed, []);
  assert.deepEqual(built.rebuilt, [app.name]);
  const apiBeforeFailedWrite = fs.readFileSync(api);
  const staleApi = "export type Stale = true;";
  fs.writeFileSync(api, staleApi);
  const skipApi = path.join(app.folder, "skip-api-write");
  fs.writeFileSync(skipApi, "");
  const incomplete = await rebuildAllTypes({ ...context, useBuildCache: false });
  assert.deepEqual(incomplete.failed, []);
  assert.deepEqual(incomplete.rebuilt, [app.name]);
  assert.equal(fs.readFileSync(api, "utf8"), staleApi);
  fs.unlinkSync(skipApi);
  const stillCached = await rebuildAllTypes(context);
  assert.deepEqual(stillCached.current, [app.name]);
  assert.equal(fs.readFileSync(api, "utf8"), staleApi);
  const repaired = await rebuildAllTypes({ ...context, useBuildCache: false });
  assert.deepEqual(repaired.failed, []);
  assert.deepEqual(repaired.rebuilt, [app.name]);
  assert.deepEqual(fs.readFileSync(api), apiBeforeFailedWrite);
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);

  const apiPublished = path.join(app.folder, "api-published");
  const releasePublication = path.join(app.folder, "release-publication");
  const cleanupResumed = path.join(app.folder, "cleanup-resumed");
  const failZipRename = path.join(app.folder, "fail-zip-rename");
  const apiBeforeReplacement = path.join(app.folder, "api-before-replacement");
  fs.appendFileSync(
    file,
    `
const fs = require("node:fs");
const path = require("node:path");
const rename = fs.renameSync;
const remove = fs.rmSync;
fs.renameSync = (from, to) => {
  if (to === ${JSON.stringify(zip)} && fs.existsSync(${JSON.stringify(failZipRename)}))
    throw new Error("fixture ZIP rename failed");
  if (to === ${JSON.stringify(api)} && path.dirname(from).startsWith(${JSON.stringify(path.join(dist, ".mf-stage-"))}) &&
      fs.existsSync(${JSON.stringify(failZipRename)}))
    fs.writeFileSync(${JSON.stringify(apiBeforeReplacement)}, fs.readFileSync(to));
  rename(from, to);
  if (to === ${JSON.stringify(api)}) {
    fs.writeFileSync(${JSON.stringify(apiPublished)}, "");
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 250 && !fs.existsSync(${JSON.stringify(releasePublication)}); i++)
      Atomics.wait(wait, 0, 0, 20);
  }
};
fs.rmSync = (target, options) => {
  if (typeof target === "string" && path.basename(target).startsWith(".mf-stage-") &&
      fs.existsSync(${JSON.stringify(apiPublished)}) && !fs.existsSync(${JSON.stringify(failZipRename)})) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    fs.writeFileSync(${JSON.stringify(cleanupResumed)}, "");
  }
  remove(target, options);
};
require("node:module").syncBuiltinESMExports();
`,
  );
  fs.writeFileSync(
    tsconfig,
    fs.readFileSync(tsconfig, "utf8").replace('"incremental":false', '"incremental":true'),
  );
  const nextApi = "export type Committed = true;";
  fs.writeFileSync(path.join(app.folder, "index.ts"), nextApi);
  fs.writeFileSync(ambient, 'declare type Fixture = "committed";');
  const duringPublication = new AbortController();
  const completion = generateLocalFederatedTypes(
    {
      appDir: app.folder,
      name: app.name,
      configFile: file,
      envMode: "development",
      workspaceFingerprint: "cancel-during-publication",
    },
    undefined,
    undefined,
    duringPublication.signal,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    for (let i = 0; i < 250 && !fs.existsSync(apiPublished); i++) {
      const status = await Promise.race([completion.then(() => "finished"), delay(20, "waiting")]);
      assert.equal(status, "waiting");
    }
    assert.ok(fs.existsSync(apiPublished));
    duringPublication.abort();
    await Promise.race([completion, delay(500)]);
  } finally {
    fs.writeFileSync(releasePublication, "");
  }
  assert.equal(await completion, duringPublication.signal.reason);
  assert.equal(fs.readFileSync(api, "utf8"), nextApi);
  assert.match(fs.readFileSync(zip, "utf8"), /Fixture = "committed"/);
  assert.equal(fs.existsSync(cleanupResumed), false);
  assert.deepEqual(fs.readdirSync(dist).sort(), ["previous-api.d.ts", "previous-api.zip"]);

  const committedZip = fs.readFileSync(zip);
  const fileStat = fs.statSync(api);
  const outputGroup = fs.statSync(dist).gid;
  const otherGroup = process.getgroups?.().find((gid) => gid !== outputGroup);
  if (otherGroup !== undefined) fs.chownSync(api, fileStat.uid, otherGroup);
  fs.chmodSync(api, 0o640);
  const expectedMetadata = fs.statSync(api);
  fs.writeFileSync(path.join(app.folder, "index.ts"), "export type RolledBack = true;");
  fs.writeFileSync(failZipRename, "");
  let releaseCleanup = () => {};
  const holdCleanup = new Promise<void>((resolve) => (releaseCleanup = resolve));
  let recoveryCleanup: Promise<void> | undefined;
  const remove = fs.promises.rm;
  const cleanup = t.mock.method(fs.promises, "rm", (...args: Parameters<typeof remove>) => {
    const [target] = args;
    if (typeof target === "string" && path.basename(target).startsWith(".mf-output-backup-")) {
      recoveryCleanup = holdCleanup.then(() => remove(...args));
      return recoveryCleanup;
    }
    return remove(...args);
  });
  syncBuiltinESMExports();
  try {
    const build = generateLocalFederatedTypes({
      appDir: app.folder,
      name: app.name,
      configFile: file,
      envMode: "development",
      workspaceFingerprint: "rollback-api-metadata",
    });
    await assert.rejects(
      Promise.race([build, delay(5000, "waiting for cleanup", { ref: false })]),
      /fixture ZIP rename failed/,
    );
    const restored = fs.statSync(api);
    assert.equal(restored.uid, expectedMetadata.uid);
    assert.equal(restored.gid, expectedMetadata.gid);
    assert.equal(restored.mode, expectedMetadata.mode);
    assert.equal(restored.ino, expectedMetadata.ino);
    assert.equal(fs.readFileSync(apiBeforeReplacement, "utf8"), nextApi);
    assert.equal(fs.readFileSync(api, "utf8"), nextApi);
    assert.deepEqual(fs.readFileSync(zip), committedZip);
    assert.ok(recoveryCleanup);
    releaseCleanup();
    await recoveryCleanup;
    assert.deepEqual(fs.readdirSync(dist).sort(), ["previous-api.d.ts", "previous-api.zip"]);
  } finally {
    releaseCleanup();
    cleanup.mock.restore();
    syncBuiltinESMExports();
  }

  fs.rmSync(failZipRename);
  if (process.platform === "darwin") {
    const rebuildWithMetadata = async () => {
      const before = [zip, api].map((output) => fs.statSync(output).ino);
      const report = await rebuildAllTypes({ ...context, useBuildCache: false });
      assert.deepEqual(report.failed, []);
      assert.deepEqual(report.rebuilt, [app.name]);
      assert.deepEqual(
        [zip, api].map((output) => fs.statSync(output).ino),
        before,
      );
    };
    for (const output of [zip, api]) {
      execFileSync("/bin/chmod", ["+a", "user:nobody deny read", output]);
      await rebuildWithMetadata();
      assert.match(execFileSync("/bin/ls", ["-le", output], { encoding: "utf8" }), /deny read/);
      execFileSync("/bin/chmod", ["-N", output]);
    }
    execFileSync("/usr/bin/xattr", ["-w", "org.mf.fixture", "keep me", api]);
    await rebuildWithMetadata();
    assert.equal(
      execFileSync("/usr/bin/xattr", ["-p", "org.mf.fixture", api], { encoding: "utf8" }).trim(),
      "keep me",
    );
    execFileSync("/usr/bin/xattr", ["-d", "org.mf.fixture", api]);
  }
  fs.writeFileSync(path.join(app.folder, "retain-types"), "");
  const retained = await rebuildAllTypes({ ...context, useBuildCache: false });
  assert.deepEqual(retained.failed, []);
  assert.deepEqual(retained.rebuilt, [app.name]);
  const retainedTypesPath = path.join(dist, "previous-api");
  const retainedDeclaration = path.join(retainedTypesPath, "compiled-types/index.d.ts");
  assert.ok(fs.existsSync(retainedDeclaration));
  const directBuildInfo = fs.readFileSync(path.join(app.folder, "direct-build-info-path"), "utf8");
  assert.equal(fs.existsSync(directBuildInfo), false);
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);
  fs.rmSync(retainedTypesPath, { recursive: true });
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);
  assert.equal(fs.existsSync(retainedDeclaration), false);
  assert.deepEqual((await rebuildAllTypes({ ...context, useBuildCache: false })).rebuilt, [
    app.name,
  ]);
  assert.equal(fs.readFileSync(retainedDeclaration, "utf8"), "export {};");
  fs.writeFileSync(retainedDeclaration, "export type RemovedOnRebuild = true;");
  assert.deepEqual((await rebuildAllTypes(context)).current, [app.name]);
  assert.deepEqual((await rebuildAllTypes({ ...context, useBuildCache: false })).rebuilt, [
    app.name,
  ]);
  assert.equal(fs.readFileSync(retainedDeclaration, "utf8"), "export {};");
});

test("staged generation preserves outputs when hard links are unavailable", async (t) => {
  if (!canInspectExistingOutputMetadata()) {
    t.skip("Staging existing outputs requires readable ACL and extended attributes");
    return;
  }
  const f = fixture(t);
  const app = f.app("catalog", 4501);
  const decoder = path.join(path.dirname(app.folder), "node_modules/adm-zip/index.js");
  fs.writeFileSync(
    decoder,
    fs.readFileSync(decoder, "utf8").replace(
      "this.content = bytes.subarray(4);",
      `const start = 30 + bytes.readUInt16LE(26);
      this.content = bytes.subarray(start, start + bytes.readUInt32LE(18));`,
    ),
  );
  const remote = { generateAPITypes: true };
  const assets = ({ typesFolder = "@mf-types" }) => {
    const base = path.join(app.folder, "dist", typesFolder);
    return { zipTypesPath: base + ".zip", apiTypesPath: base + ".d.ts" };
  };
  const { zipTypesPath, apiTypesPath } = assets({});
  const link = fs.linkSync;
  const rename = fs.renameSync;
  const measure = async <T>(_phase: unknown, run: () => Promise<T>) => run();
  for (const code of ["EPERM", "ENOTSUP"]) {
    for (const failApi of [true, false]) {
      writeZip(zipTypesPath, "old ZIP");
      fs.writeFileSync(apiTypesPath, "old API");
      if (process.platform !== "win32") {
        fs.chmodSync(zipTypesPath, 0o600);
        fs.chmodSync(apiTypesPath, 0o640);
      }
      const oldZip = fs.statSync(zipTypesPath).ino;
      const oldApi = fs.statSync(apiTypesPath).ino;
      const mockLink = t.mock.method(fs, "linkSync", (...args: Parameters<typeof link>) => {
        if (code === "ENOTSUP" || args[0] === apiTypesPath)
          throw Object.assign(new Error("Fixture cannot create hard link"), { code });
        return link(...args);
      });
      const mockRename = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
        if (failApi && args[1] === apiTypesPath) throw new Error("Fixture cannot replace the API");
        return rename(...args);
      });
      syncBuiltinESMExports();
      const stage = stageTypesOutput(remote, zipTypesPath, app.folder, assets, () => {});
      assert.ok(stage);
      try {
        const next = assets(stage.options);
        fs.mkdirSync(path.dirname(next.zipTypesPath), { recursive: true });
        writeRemoteZip(next.zipTypesPath, "new ZIP");
        fs.writeFileSync(next.apiTypesPath, "new API");
        const publication = await stage.preparePublication(measure, true);
        assert.equal(publication.archiveIndex?.fileCount, 1);
        assert.ok(publication.publish);
        const result = publication.publish(async () => {});
        if (failApi) {
          await assert.rejects(result, /Fixture cannot replace the API/);
          assert.equal(fs.statSync(zipTypesPath).ino, oldZip);
          assert.equal(fs.statSync(apiTypesPath).ino, oldApi);
        } else {
          const promoted = await result;
          assert.equal(promoted.zipPath, zipTypesPath);
          assert.equal(promoted.zipHash, publication.zipHash);
          assert.deepEqual(promoted.archiveIndex, publication.archiveIndex);
        }
        assert.match(fs.readFileSync(zipTypesPath, "utf8"), failApi ? /old ZIP/ : /new ZIP/);
        assert.equal(fs.readFileSync(apiTypesPath, "utf8"), failApi ? "old API" : "new API");
        if (process.platform !== "win32") {
          assert.equal(fs.statSync(zipTypesPath).mode & 0o777, 0o600);
          assert.equal(fs.statSync(apiTypesPath).mode & 0o777, 0o640);
        }
      } finally {
        stage.dispose();
        mockRename.mock.restore();
        mockLink.mock.restore();
        syncBuiltinESMExports();
      }
    }
  }
});

test("Windows output paths continue to use direct SDK generation", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const staged = stageTypesOutput(
      {},
      "",
      "",
      () => {
        assert.fail("staging must decline Windows paths before querying the SDK");
      },
      () => {},
    );
    assert.equal(staged, undefined);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("rebuilding one app forces its generation and reuses only its required local dependencies", async (t) => {
  const f = fixture(t);
  const leaf = f.app("leaf", 4501);
  const selected = f.app("selected", 4502, { consumeTypes: true, remotes: [remote(leaf)] });
  const shell = f.app("shell", 4503, { consumeTypes: true, remotes: [remote(selected)] });
  const other = f.app("other", 4504);
  const updates = new Set<string>();
  const context = f.context([shell, selected, other, leaf], {
    target: selected.name,
    status: (rows) => rows.forEach(({ app }) => updates.add(app)),
  });
  const generated: string[] = [];
  const io = {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((folder) => {
      generated.push(path.basename(folder));
      return writeZip(path.join(folder, "dist", "@mf-types.zip"), "types");
    }),
  };
  const first = await rebuildAllTypes(context, io);
  assert.deepEqual(first.rebuilt, ["leaf", "selected"]);
  assert.deepEqual(first.installed, [{ consumer: "selected", alias: "leaf" }]);
  const second = await rebuildAllTypes(context, io);
  assert.deepEqual(second.current, ["leaf"]);
  assert.deepEqual(second.rebuilt, ["selected"]);
  assert.deepEqual(generated, ["leaf", "selected", "selected"]);
  assert.deepEqual(updates, new Set(["leaf", "selected"]));
  assert.equal(fs.existsSync(typeFile(shell, "selected")), false);
});

test("cycles, unresolved remotes and failed producers block only dependent chains", async (t) => {
  const f = fixture(t);
  const a = f.app("cycle-a", 4501, { consumeTypes: true });
  const b = f.app("cycle-b", 4502, { consumeTypes: true, remotes: [remote(a)] });
  a.remotes = [remote(b)];
  const failed = f.app("failed", 4503);
  const dependent = f.app("dependent", 4504, { consumeTypes: true, remotes: [remote(failed)] });
  const healthy = f.app("healthy", 4505);
  const unresolved = f.app("unresolved", 4506, {
    consumeTypes: true,
    remotes: [{ alias: "unknown", name: "not-in-workspace", url: null }],
  });
  const report = await rebuildAllTypes(f.context([a, b, failed, dependent, healthy, unresolved]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      if (appDir === failed.folder) throw new Error("compiler exited 1");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), "healthy");
    }),
  });
  assert.deepEqual(report.rebuilt, ["healthy"]);
  assert.deepEqual(report.failed, [{ app: "failed", reason: "compiler exited 1" }]);
  assert.deepEqual(report.skipped.map(({ app }) => app).sort(), [
    "cycle-a",
    "cycle-b",
    "dependent",
    "unresolved",
  ]);
  assert.match(
    report.skipped.find(({ app }) => app === a.name)?.reason ?? "",
    /cycle-a → cycle-b → cycle-a/,
  );
  assert.match(
    report.skipped.find(({ app }) => app === dependent.name)?.reason ?? "",
    /Dependency failed/,
  );
  assert.match(
    report.skipped.find(({ app }) => app === unresolved.name)?.reason ?? "",
    /Unresolved URL for unknown/,
  );
  assert.deepEqual(report.installed, []);
});

test("duplicate federation names skip both configurations and their local consumers", async (t) => {
  const f = fixture(t);
  const first = { ...f.app("first", 4601), name: "duplicate", settingsKey: "first" };
  const second = { ...f.app("second", 4602), name: "duplicate", settingsKey: "second" };
  const consumer = f.app("consumer", 4603, { consumeTypes: true, remotes: [remote(second)] });
  const independent = f.app("independent", 4604);
  const report = await rebuildAllTypes(f.context([first, second, consumer, independent]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((folder) => {
      assert.equal(folder, independent.folder);
      return writeZip(path.join(folder, "dist", "@mf-types.zip"), "independent");
    }),
  });
  assert.deepEqual(report.rebuilt, ["independent"]);
  assert.deepEqual(
    report.skipped.map(({ app }) => app),
    ["first", "second", "consumer"],
  );
  assert.ok(report.skipped[0].reason.includes(first.configFile));
  assert.ok(report.skipped[1].reason.includes(second.configFile));
  assert.ok(report.skipped.slice(0, 2).every((item) => !item.problems?.length));
  assert.match(report.skipped[2].reason, /Dependency duplicate/);
});

test("bulk rebuild reports compiler locations, isolates config errors and keeps independent apps running", async (t) => {
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, text) => messages.push(text) });
  const f = fixture(t);
  const root = path.dirname(f.app("healthy", 4601).folder);
  const { folder: broken } = f.app("broken", 4602);
  const { folder: invalid } = f.app("invalid", 4603);
  const { folder: config } = f.app("bad-tsconfig", 4604);
  for (const [app, port] of [
    ["healthy", 4601],
    ["broken", 4602],
    ["bad-tsconfig", 4604],
  ] as const) {
    const folder = path.join(root, app);
    fs.writeFileSync(
      path.join(folder, "rsbuild.config.cjs"),
      `
const { pluginModuleFederation } = require('@module-federation/rsbuild-plugin');
module.exports = { server: { port: ${port} }, plugins: [pluginModuleFederation({
  name: '${app}', exposes: { './index': './index.ts' }, dts: true
})] };`,
    );
    fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"include":["index.ts"]}');
  }
  fs.writeFileSync(path.join(broken, "index.ts"), '\nexport const value: number = "text";');
  fs.writeFileSync(path.join(invalid, "rsbuild.config.ts"), "// comment\nexport default }");
  fs.writeFileSync(path.join(config, "broken.json"), '{\n  "compilerOptions": }\n');
  fs.writeFileSync(path.join(config, "tsconfig.json"), '{"extends":"./broken.json"}');
  installGeneratorFixture(
    broken,
    `
const compile = require('node:util').promisify(require('node:child_process').execFile);
try {
  await compile(process.execPath, [${JSON.stringify(path.resolve("node_modules/typescript/bin/tsc"))}, '--pretty', 'false', '--noEmit', '--project', 'tsconfig.json'], { cwd: dtsManagerOptions.remote.context });
} catch { throw new Error('SDK dropped compiler output'); }
`,
  );
  installGeneratorFixture(
    path.join(root, "healthy"),
    `
const fs = require('node:fs');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/@mf-types.zip', Buffer.concat([Buffer.from([0x50,0x4b,3,4]), Buffer.from('ok')]));
`,
  );
  const { apps, skipped } = resolveRebuildApps(
    [{ name: "root", path: root }],
    {
      apps: Object.fromEntries(
        ["healthy", "broken", "invalid", "bad-tsconfig"].map((name) => [name, { path: name }]),
      ),
      envMode: "development",
      ignorePaths: [],
      extraManifestUrls: [],
      structure: "tree",
    },
    noLog,
  );
  assert.equal(skipped[0]?.app, "invalid");
  assert.equal(skipped[0].problems?.[0].file, path.join(invalid, "rsbuild.config.ts"));
  assert.equal(skipped[0].problems?.[0].line, 2);
  const status = new Map<string, string>();
  const report = await rebuildAllTypes(
    f.context(apps, {
      log,
      status: (updates) => updates.forEach(({ app, status: next }) => status.set(app, next)),
    }),
  );
  const compiler = report.failed.find(({ app }) => app === "broken");
  assert.equal(compiler?.reason, "SDK dropped compiler output");
  assert.match(
    messages.find(
      (line) => line.startsWith("types.rebuild.all.app") && line.includes("app=broken "),
    ) ?? "",
    /status=failed.*prepareGenerationMs=\d+ inputsMs=\d+ compileMs=[1-9]\d* zipMs=0 queueMs=\d+ processMs=\d+/,
  );
  assert.deepEqual(compiler?.problems, [
    {
      file: path.join(broken, "index.ts"),
      line: 2,
      column: 14,
      code: "TS2322",
      message: "Type 'string' is not assignable to type 'number'.",
    },
  ]);
  const tsconfig = report.failed.find(({ app }) => app === "bad-tsconfig");
  assert.equal(tsconfig?.problems?.[0].file, fs.realpathSync(path.join(config, "broken.json")));
  assert.equal(tsconfig?.problems?.[0].line, 2);
  assert.deepEqual(report.rebuilt, ["healthy"]);
  assert.equal(status.get("broken"), "failed");
  assert.equal(status.get("healthy"), "rebuilt");
  fs.writeFileSync(path.join(config, "broken.json"), '{\n  "extends": "./missing.json"\n}');
  const missing = await rebuildAllTypes(
    f.context(apps.filter((app) => app.name === "bad-tsconfig")),
  );
  assert.equal(
    missing.failed[0]?.problems?.[0].file,
    fs.realpathSync(path.join(config, "broken.json")),
  );
  assert.equal(missing.failed[0]?.problems?.[0].line, 2);
  const nested = path.join(config, "nested");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, "missing.json"), "{}");
  fs.writeFileSync(path.join(nested, "base.json"), '{"extends":"./missing.json"}');
  const rootConfig = path.join(config, "tsconfig.json");
  fs.writeFileSync(rootConfig, '{\n\n  "extends": ["./missing.json", "./nested/base.json"]\n}');
  const sameSpecifier = await rebuildAllTypes(
    f.context(apps.filter((app) => app.name === "bad-tsconfig")),
  );
  assert.equal(sameSpecifier.failed[0]?.problems?.[0].file, fs.realpathSync(rootConfig));
  assert.equal(sameSpecifier.failed[0]?.problems?.[0].line, 3);
});

for (const [mode, tsconfig] of [
  ["include", { include: ["src/**/*.ts"], exclude: ["contracts", "excluded"] }],
  ["files", { files: ["src/value.ts"] }],
] as const) {
  test(`compiler inputs outside tsconfig ${mode} invalidate the archive without scanning generated output`, async (t) => {
    const f = fixture(t);
    const { folder } = f.app("catalog", 4501);
    fs.writeFileSync(
      path.join(folder, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "esnext", moduleResolution: "bundler" },
        ...tsconfig,
      }),
    );
    const source = path.join(folder, "src", "value.ts");
    const contracts = path.join(mode === "include" ? folder : path.dirname(folder), "contracts");
    const declaration = path.join(contracts, "contract.d.ts");
    const specifier = path
      .relative(path.dirname(source), declaration)
      .split(path.sep)
      .join("/")
      .replace(/\.d\.ts$/, "");
    fs.mkdirSync(path.dirname(source));
    fs.mkdirSync(contracts);
    fs.writeFileSync(
      source,
      `import { revision } from ${JSON.stringify(specifier)};\nexport const value = revision();\n`,
    );
    const firstType = 'export declare function revision(): "first";';
    const secondType = 'export declare function revision(): "second-version";';
    fs.writeFileSync(declaration, firstType);
    fs.writeFileSync(
      path.join(folder, "rsbuild.config.cjs"),
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { server: { port: 4501 }, plugins: [pluginModuleFederation({
  name: "catalog",
  exposes: { "./value": "./src/value.ts" },
  dts: { generateTypes: true }
})] };
`,
    );
    installGeneratorFixture(
      folder,
      `
fs.mkdirSync("dist", { recursive: true });
fs.mkdirSync("package-types", { recursive: true });
fs.writeFileSync("package-types/output.d.ts", "export declare const generated: true;");
fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([
  Buffer.from([0x50, 0x4b, 3, 4]), fs.readFileSync(${JSON.stringify(declaration)})
]));
`,
    );
    const catalog = readAppFolder(folder, "development", "catalog");
    assert.ok(catalog?.generateTypes);
    const shell = f.app("shell", 4502, {
      hasExposes: false,
      consumeTypes: true,
      remotes: [remote(catalog)],
    });
    const context = f.context([catalog, shell]);
    const excluded = path.join(folder, "excluded");
    fs.mkdirSync(excluded);
    fs.chmodSync(excluded, 0o000);
    try {
      const first = await rebuildAllTypes(context);
      assert.deepEqual(first.failed, []);
      assert.deepEqual(first.rebuilt, ["catalog"]);
      assert.ok(fs.existsSync(path.join(folder, "package-types", "output.d.ts")));
      assert.equal(fs.readFileSync(typeFile(shell, "catalog"), "utf8"), firstType);
      assert.deepEqual((await rebuildAllTypes(context)).current, ["catalog"]);

      fs.writeFileSync(declaration, secondType);
      const updated = await rebuildAllTypes(context);
      assert.deepEqual(updated.failed, []);
      assert.deepEqual(updated.rebuilt, ["catalog"]);
      assert.equal(fs.readFileSync(typeFile(shell, "catalog"), "utf8"), secondType);
      assert.equal(
        f.confirmations.generation(catalog.name)?.sourceFingerprint,
        sourceIdentity(catalog.folder, catalog.tsconfig, catalog.typesFolder).fingerprint,
      );
      assert.deepEqual((await rebuildAllTypes(context)).current, ["catalog"]);
    } finally {
      fs.chmodSync(excluded, 0o700);
    }
  });
}

test("bulk rebuild verifies installed dependencies again after type publication", async (t) => {
  const f = fixture(t);
  const base = f.app("base", 4501);
  const catalog = f.app("catalog", 4502, { consumeTypes: true, remotes: [remote(base)] });
  const shop = f.app("shop", 4503, { consumeTypes: true, remotes: [remote(catalog)] });
  const declaration = typeFile(catalog, base.name);
  fs.mkdirSync(path.dirname(declaration), { recursive: true });
  fs.writeFileSync(declaration, base.name);
  const messages: string[] = [];
  const log = createLogger({
    enabled: () => true,
    write: (_level, message) => messages.push(message),
  }).operation("rebuild-all");
  const generate = mockGeneration((appDir) =>
    writeZip(path.join(appDir, "dist/@mf-types.zip"), path.basename(appDir)),
  );
  const report = await rebuildAllTypes(f.context([shop, catalog, base], { log }), {
    ...unused,
    async generateLocalFederatedTypes(input, _timeout, _onFailure, _signal, beforePublish) {
      const archive = await generate(input);
      assert.ok(beforePublish);
      await beforePublish();
      if (input.name === catalog.name) {
        const installed = path.dirname(typeFile(catalog, base.name));
        fs.writeFileSync(path.join(installed, "another.d.ts"), "export type Changed = true;");
      }
      return archive;
    },
  });
  assert.deepEqual(report.rebuilt, [base.name]);
  assert.equal(report.failed[0]?.app, catalog.name);
  assert.match(report.failed[0]?.reason ?? "", /Installed dependency types changed/);
  assert.equal(f.confirmations.generation(catalog.name), null);
  assert.equal(report.skipped[0]?.app, shop.name);
  const profiles = messages.filter((line) => line.startsWith("fingerprint.types.miss "));
  assert.equal(profiles.length, 3);
  for (const [index, phase] of ["prepare", "before-publish", "after-generation"].entries()) {
    assert.match(profiles[index], /operation=1 source=rebuild-all /);
    assert.match(profiles[index], /scanMs=\d+ readMs=\d+ hashMs=\d+ /);
    assert.match(profiles[index], new RegExp(`app=catalog alias=base phase=${phase}$`));
  }
});

test("a missing manifest URL uses the ZIP of the named workspace dependency", async (t) => {
  const f = fixture(t);
  const catalog = f.app("catalog", 4501);
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [{ ...remote(catalog), url: null }],
  });
  const report = await rebuildAllTypes(f.context([shell, catalog], { target: shell.name }), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((folder) =>
      writeZip(path.join(folder, "dist", "@mf-types.zip"), path.basename(folder)),
    ),
  });
  assert.deepEqual(report.rebuilt, [catalog.name, shell.name]);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.skipped, []);
  assert.equal(fs.readFileSync(typeFile(shell, catalog.name), "utf8"), catalog.name);
});

test("bulk and single builds use workspace types when configured external manifests are unavailable", async (t) => {
  const f = fixture(t);
  const schema = f.app("schema", 4501);
  const unreachable = (app: LocalApp) => ({
    ...remote(app),
    url: `https://unavailable.example/${app.name}/mf-manifest.json`,
  });
  const catalog = f.app("catalog", 4502, {
    consumeTypes: true,
    remotes: [unreachable(schema)],
  });
  const shell = f.app("shell", 4503, {
    consumeTypes: true,
    remotes: [unreachable(catalog), unreachable(schema)],
  });
  const unrelated = f.app("unrelated", 4504);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const io = {
    ...unused,
    installRemoteTypes,
    generateLocalFederatedTypes: mockGeneration((folder) =>
      writeZip(path.join(folder, "dist", "@mf-types.zip"), path.basename(folder)),
    ),
  };
  const apps = [shell, catalog, unrelated, schema];
  const installedByApp = new Map<string, readonly string[]>();
  const single = await rebuildAllTypes(
    f.context(apps, {
      target: shell.name,
      status(rows) {
        for (const row of rows) if (row.installed) installedByApp.set(row.app, row.installed);
      },
    }),
    io,
  );
  assert.deepEqual(single.failed, []);
  assert.deepEqual(single.rebuilt, [schema.name, catalog.name, shell.name]);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(fs.readFileSync(typeFile(shell, catalog.name), "utf8"), catalog.name);
  assert.equal(fs.readFileSync(typeFile(shell, schema.name), "utf8"), schema.name);
  assert.deepEqual(installedByApp.get(shell.name), [catalog.name, schema.name]);
  assert.deepEqual(installedByApp.get(catalog.name), [schema.name]);
  assert.equal(
    f.confirmations.install({
      consumer: shell.name,
      alias: catalog.name,
      remoteName: catalog.name,
    })?.fromManifest,
    false,
  );
  const bulk = await rebuildAllTypes(f.context(apps), io);
  assert.deepEqual(bulk.failed, []);
  assert.ok(bulk.rebuilt.includes(unrelated.name));
});

test("a single rebuild with available or already installed staging types leaves the local fallback alone", async (t) => {
  const f = fixture(t);
  const catalog = f.app("catalog", 4501);
  const stagingUrl = "https://staging.example/catalog/mf-manifest.json";
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [{ ...remote(catalog), url: stagingUrl }],
  });
  const stagingZip = writeRemoteZip(path.join(catalog.folder, "staging.zip"), "staging");
  serveZip(t, stagingUrl, stagingZip.zipPath);
  const statusNames = new Set<string>();
  const context = f.context([catalog, shell], {
    target: shell.name,
    status: (rows) => rows.forEach(({ app }) => statusNames.add(app)),
  });
  const io = {
    ...unused,
    installRemoteTypes,
    generateLocalFederatedTypes: mockGeneration((folder) => {
      assert.equal(folder, shell.folder);
      const stagingTypes = fs.readFileSync(typeFile(shell, catalog.name), "utf8");
      return writeZip(path.join(folder, "dist", "@mf-types.zip"), stagingTypes);
    }),
  };
  const first = await rebuildAllTypes(context, io);
  assert.deepEqual(first.failed, []);
  assert.deepEqual(first.rebuilt, [shell.name]);
  assert.equal(fs.readFileSync(typeFile(shell, catalog.name), "utf8"), "staging");

  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const second = await rebuildAllTypes(context, io);
  assert.deepEqual(second.failed, []);
  assert.deepEqual(second.rebuilt, [shell.name]);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(statusNames, new Set([shell.name]));
});

for (const [mode, unavailable] of [
  ["bulk", "alpha"],
  ["bulk", "beta"],
  ["single", "alpha"],
]) {
  test(`${mode} rebuild resolves mutual external links when the ${unavailable} manifest returns 503`, async (t) => {
    const f = fixture(t);
    const alpha = f.app("alpha", 4501, { consumeTypes: true, remotes: [] });
    const beta = f.app("beta", 4502, { consumeTypes: true, remotes: [] });
    const origin = (name: string) => `https://staging.example/${name}/`;
    const staged = (app: LocalApp) => ({
      ...remote(app),
      url: `${origin(app.name)}mf-manifest.json`,
    });
    alpha.remotes.push(staged(beta));
    beta.remotes.push(staged(alpha));
    const [producer, consumer] = unavailable === alpha.name ? [alpha, beta] : [beta, alpha];
    const archive = writeRemoteZip(path.join(consumer.folder, "staging.zip"), "staging");
    const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      if (String(input) === staged(producer).url) return new Response(null, { status: 503 });
      if (String(input) === staged(consumer).url)
        return Response.json({
          metaData: { publicPath: origin(consumer.name), types: { zip: "types.zip" } },
        });
      assert.equal(String(input), `${origin(consumer.name)}types.zip`);
      return new Response(fs.readFileSync(archive.zipPath));
    });
    const target = mode === "single" ? consumer.name : undefined;
    const report = await rebuildAllTypes(f.context([alpha, beta], { target }), {
      ...unused,
      installRemoteTypes,
      generateLocalFederatedTypes: mockGeneration((folder) =>
        writeZip(path.join(folder, "dist", "@mf-types.zip"), path.basename(folder)),
      ),
    });
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.skipped, []);
    assert.deepEqual(report.rebuilt, [producer.name, consumer.name]);
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal(fs.readFileSync(typeFile(producer, consumer.name), "utf8"), "staging");
    assert.equal(fs.readFileSync(typeFile(consumer, producer.name), "utf8"), producer.name);
  });
}

test("a possible local fallback does not create a cycle when the external manifest is available", async (t) => {
  const f = fixture(t);
  const shell = f.app("shell", 4501, { consumeTypes: true, remotes: [] });
  const catalog = f.app("catalog", 4502, { consumeTypes: true, remotes: [remote(shell)] });
  const stagingUrl = `https://staging.example/${catalog.name}/mf-manifest.json`;
  shell.remotes.push({ ...remote(catalog), url: stagingUrl });
  const stagingZip = writeRemoteZip(path.join(catalog.folder, "staging.zip"), "staging");
  serveZip(t, stagingUrl, stagingZip.zipPath);
  const report = await rebuildAllTypes(f.context([shell, catalog]), {
    ...unused,
    installRemoteTypes,
    generateLocalFederatedTypes: mockGeneration((folder) =>
      writeZip(path.join(folder, "dist", "@mf-types.zip"), path.basename(folder)),
    ),
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.rebuilt, [shell.name, catalog.name]);
  assert.equal(fs.readFileSync(typeFile(shell, catalog.name), "utf8"), "staging");
});

test("a staging URL uses external types even when a same-named local producer fails", async (t) => {
  const f = fixture(t);
  const catalog = f.app("catalog", 4501);
  const staging = "https://staging.example/catalog/mf-manifest.json";
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [{ alias: "catalog", name: "catalog", url: staging }],
  });
  const file = typeFile(shell, "catalog");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "local catalog from a per-row rebuild");
  f.confirmations.saveInstall(
    { consumer: shell.name, alias: "catalog", remoteName: catalog.name, url: staging },
    treeFingerprint(path.dirname(file)),
    "local-zip",
  );
  const requests: string[] = [];
  const context = f.context([catalog, shell]);
  const io: NonNullable<Parameters<typeof rebuildAllTypes>[1]> = {
    ...unused,
    async installRemoteTypes(app, dependency, url) {
      requests.push(url);
      const file = typeFile(app, dependency.alias);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "staging");
      return { zipHash: "staging", filesFingerprint: treeFingerprint(path.dirname(file)) };
    },
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      if (appDir === catalog.folder) throw new Error("catalog unavailable");
      return writeZip(
        path.join(appDir, "dist", "@mf-types.zip"),
        fs.readFileSync(typeFile(shell, "catalog"), "utf8"),
      );
    }),
  };
  const report = await rebuildAllTypes(context, io);
  assert.deepEqual(requests, [staging]);
  assert.deepEqual(report.rebuilt, ["shell"]);
  assert.deepEqual(report.failed, [{ app: "catalog", reason: "catalog unavailable" }]);
  assert.deepEqual(report.skipped, []);
  assert.equal(fs.readFileSync(typeFile(shell, "catalog"), "utf8"), "staging");
  const second = await rebuildAllTypes(context, io);
  assert.deepEqual(second.current, ["shell"]);
  assert.deepEqual(requests, [staging]);
});

test("bulk rebuild fetches scoped remote types into the nested directory before generating", async (t) => {
  const f = fixture(t);
  const alias = "@fixture/ui-kit";
  const origin = "https://assets.example.test/";
  const manifestUrl = `${origin}mf-manifest.json`;
  const zipUrl = `${origin}types.zip`;
  const consumer = f.app("fixture-client", 4502, {
    consumeTypes: true,
    remotes: [{ alias, name: "fixture-library", url: manifestUrl }],
  });
  const content = 'export declare const version: "fixture";';
  const archive = writeRemoteZip(path.join(consumer.folder, "fixture.zip"), content);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    requests.push(String(input));
    if (String(input) === manifestUrl)
      return Response.json({ metaData: { publicPath: origin, types: { zip: "types.zip" } } });
    assert.equal(String(input), zipUrl);
    return new Response(fs.readFileSync(archive.zipPath));
  });
  const report = await rebuildAllTypes(f.context([consumer]), {
    ...unused,
    installRemoteTypes,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      assert.equal(fs.readFileSync(typeFile(consumer, alias), "utf8"), content);
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), content);
    }),
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, [consumer.name]);
  assert.deepEqual(report.installed, [{ consumer: consumer.name, alias }]);
  assert.deepEqual(requests, [manifestUrl, zipUrl]);
});

for (const source of ["manifest", "local"] as const) {
  test(`scoped install rejects a scope replaced while loading a ${source} ZIP`, async (t) => {
    const f = fixture(t);
    const alias = "@fixture/widget";
    const origin = "https://assets.example.test/";
    const manifestUrl = `${origin}mf-manifest.json`;
    const dependency = { alias, name: "fixture-library", url: manifestUrl };
    const consumer = f.app("fixture-client", 4502, { remotes: [dependency] });
    const unrelated = f.app("fixture-unrelated", 4503);
    const installed = typeFile(consumer, alias);
    const destination = path.dirname(installed);
    const scope = path.dirname(destination);
    const oldScope = `${scope}-old`;
    const unrelatedTypes = path.join(unrelated.folder, "widget", "index.d.ts");
    fs.mkdirSync(destination, { recursive: true });
    fs.mkdirSync(path.dirname(unrelatedTypes), { recursive: true });
    fs.writeFileSync(installed, "previous");
    fs.writeFileSync(unrelatedTypes, "keep");
    const { zipPath, zipHash } = writeZip(path.join(consumer.folder, "fixture.zip"), "new");
    const replaceScope = () => {
      fs.renameSync(scope, oldScope);
      fs.symlinkSync(unrelated.folder, scope, "junction");
    };

    let pending: Promise<unknown>;
    if (source === "manifest") {
      t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        if (String(input) === manifestUrl)
          return Response.json({ metaData: { publicPath: origin, types: { zip: "types.zip" } } });
        assert.equal(String(input), `${origin}types.zip`);
        replaceScope();
        return new Response(fs.readFileSync(zipPath));
      });
      pending = installRemoteTypes(consumer, dependency, manifestUrl, "");
    } else {
      pending = installLocalTypesArchive({
        zipPath,
        expectedZipHash: zipHash,
        destination,
        appDir: consumer.folder,
      });
      await Promise.resolve();
      replaceScope();
    }

    await assert.rejects(pending, (error: unknown) => {
      const { stage, reason } = safeError(error);
      assert.equal(stage, "destination");
      assert.equal(reason, "path-escape");
      return true;
    });
    assert.equal(fs.readFileSync(unrelatedTypes, "utf8"), "keep");
    assert.equal(fs.readFileSync(path.join(oldScope, "widget", "index.d.ts"), "utf8"), "previous");
    assert.deepEqual(fs.readdirSync(unrelated.folder).sort(), ["index.ts", "widget"]);
  });
}

test("a missing scope still protects its existing types root while a ZIP loads", async (t) => {
  const f = fixture(t);
  const app = f.app("fixture-client", 4502);
  const root = path.join(app.folder, app.typesFolder);
  const installed = typeFile(app, "@fixture/widget");
  const archive = writeZip(path.join(app.folder, "fixture.zip"), "new");
  fs.mkdirSync(root);

  await assert.rejects(
    () =>
      installTypesArchive({
        appDir: app.folder,
        destination: path.dirname(installed),
        url: "https://assets.example.test/types.zip",
        fetchImpl: async () => {
          fs.renameSync(root, `${root}-old`);
          fs.mkdirSync(path.dirname(installed), { recursive: true });
          fs.writeFileSync(installed, "previous");
          return new Response(fs.readFileSync(archive.zipPath));
        },
      }),
    (error: unknown) => {
      assert.equal(safeError(error).reason, "path-escape");
      return true;
    },
  );
  assert.equal(fs.readFileSync(installed, "utf8"), "previous");
});

test(
  "Fetch writes through a relative symlink in filesystem order",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const dependency = {
      alias: "@fixture/widget",
      name: "fixture-library",
      url: "https://fixture.example/mf-manifest.json",
    };
    const app = f.app("fixture-client", 4502, {
      consumeTypes: true,
      typesFolder: "linked-types",
      remotes: [dependency],
    });
    const unrelated = typeFile({ ...app, typesFolder: "types" }, dependency.alias);
    fs.mkdirSync(path.join(app.folder, "group", "nested"), { recursive: true });
    fs.mkdirSync(path.join(app.folder, "group", "types"));
    fs.mkdirSync(path.dirname(unrelated), { recursive: true });
    fs.writeFileSync(unrelated, "keep");
    fs.symlinkSync("group/nested", path.join(app.folder, "jump"), "dir");
    fs.symlinkSync("jump/../types", path.join(app.folder, app.typesFolder), "dir");
    const archive = writeRemoteZip(path.join(app.folder, "fixture.zip"), "new");
    serveZip(t, dependency.url, archive.zipPath);

    await installRemoteTypes(app, dependency, dependency.url, "");
    assert.equal(fs.readFileSync(typeFile(app, dependency.alias), "utf8"), "new");
    assert.equal(fs.readFileSync(unrelated, "utf8"), "keep");
  },
);

for (const source of ["HTTP", "local"] as const) {
  test(`installation checks for new overlaps after loading a ${source} ZIP`, async (t) => {
    const f = fixture(t);
    const producer = f.app("fixture-library", 4501);
    const flat = remote(producer, "@fixture");
    const first = f.app("fixture-flat", 4502, {
      consumeTypes: true,
      generateTypes: false,
      remotes: [flat],
    });
    const scoped = {
      alias: "@library/widget",
      name: "other",
      url: "https://fixture.example/mf-manifest.json",
    };
    const second = localApp("fixture-scoped", first.folder, {
      consumeTypes: true,
      generateTypes: false,
      typesFolder: "linked-types",
      remotes: [scoped],
    });
    const root = path.join(first.folder, first.typesFolder);
    const link = path.join(second.folder, second.typesFolder);
    const intermediate = path.join(root, flat.alias, "types-link");
    const existing = path.join(root, scoped.alias, "index.d.ts");
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.mkdirSync(path.dirname(intermediate));
    fs.writeFileSync(existing, "previous");
    fs.symlinkSync(root, link, "junction");
    const archive = (source === "HTTP" ? writeRemoteZip : writeZip)(
      path.join(producer.folder, "fixture.zip"),
      "new",
    );
    const relink = () => {
      fs.unlinkSync(link);
      fs.symlinkSync(root, intermediate, "junction");
      fs.symlinkSync(intermediate, link, "junction");
    };

    if (source === "HTTP") {
      serveZip(t, flat.url, archive.zipPath, relink);
      await assert.rejects(
        () => installRemoteTypes(first, flat, flat.url, "", undefined, undefined, [first, second]),
        /remote aliases share a types directory/,
      );
    } else {
      const readFile = fs.promises.readFile;
      const mock = t.mock.method(
        fs.promises,
        "readFile",
        async (...args: Parameters<typeof readFile>) => {
          if (args[0] === archive.zipPath) relink();
          return readFile(...args);
        },
      );
      syncBuiltinESMExports();
      try {
        const report = await rebuildAllTypes(f.context([producer, first, second]), {
          ...unused,
          async generateLocalFederatedTypes() {
            return { ...archive, current: false, inputsFingerprint: null };
          },
        });
        assert.deepEqual(report.installed, []);
        assert.deepEqual(report.failed, [
          { app: first.name, reason: `remote aliases share a types directory: ${flat.alias}` },
        ]);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }
    assert.equal(fs.readFileSync(typeFile(second, scoped.alias), "utf8"), "previous");
    assert.deepEqual(fs.readdirSync(root).sort(), [flat.alias, "@library"]);
  });
}

test("archive installation normalizes a destination ending in a dot component", async (t) => {
  const f = fixture(t);
  const app = f.app("fixture-client", 4502);
  const target = typeFile(app, "widget");
  const sibling = typeFile(app, "sibling");
  fs.mkdirSync(path.dirname(sibling), { recursive: true });
  fs.writeFileSync(sibling, "keep");
  const archive = writeRemoteZip(path.join(app.folder, "fixture.zip"), "new");

  await installTypesArchive({
    appDir: app.folder,
    destination: `${path.dirname(target)}${path.sep}.`,
    url: "https://fixture.example/types.zip",
    fetchImpl: async () => new Response(fs.readFileSync(archive.zipPath)),
  });
  assert.equal(fs.readFileSync(target, "utf8"), "new");
  assert.equal(fs.readFileSync(sibling, "utf8"), "keep");
});

const composedName = "caf\u00e9";
const decomposedName = composedName.normalize("NFD");
const overlapFixtures = [
  {
    name: "a linked alias's backing directory",
    alias: "@fixture/widget",
    protectedAlias: "other",
    protectedFolder: "@mf-types",
    physicalFolder: "@mf-types/@fixture/widget/nested",
    link: "@mf-types/other",
    linkTarget: "@mf-types/@fixture/widget/nested",
  },
  {
    name: "a directory traversed before ..",
    alias: "@fixture",
    protectedAlias: "@library/widget",
    protectedFolder: "linked-types",
    physicalFolder: "@mf-types/other/@library/widget",
    link: "linked-types",
    relativeTarget: "@mf-types/@fixture/nested/../../other",
  },
  {
    name: "an existing directory with an equivalent Unicode name",
    alias: decomposedName,
    protectedAlias: "@library/widget",
    protectedFolder: `@mf-types/${composedName}`,
    physicalFolder: `@mf-types/${composedName}/@library/widget`,
    equivalentName: composedName,
  },
  {
    name: "a symlink entry with an equivalent Unicode name",
    alias: decomposedName,
    protectedAlias: "@library/widget",
    protectedFolder: `@mf-types/${composedName}`,
    physicalFolder: "actual/@library/widget",
    link: `@mf-types/${composedName}`,
    linkTarget: "actual",
    equivalentName: composedName,
  },
  {
    name: "a hard-linked symlink with a filesystem-equivalent name",
    alias: "\u03c3",
    protectedAlias: "@library/widget",
    protectedFolder: "linked-types",
    physicalFolder: "actual/@library/widget",
    link: "@mf-types/\u03c2",
    linkTarget: "actual",
    equivalentName: "\u03c2",
    hardLink: true,
  },
  {
    name: "a hard-linked symlink when directory listing is denied",
    alias: "linked-target",
    protectedAlias: "@library/widget",
    protectedFolder: "linked-types",
    physicalFolder: "actual/@library/widget",
    link: "@mf-types/linked-target",
    linkTarget: "actual",
    hardLink: true,
    denyList: true,
  },
] as const;

for (const scenario of overlapFixtures) {
  test(`Fetch and local rebuild protect ${scenario.name}`, async (t) => {
    if ("relativeTarget" in scenario && process.platform === "win32") {
      t.skip("requires POSIX relative symlink traversal");
      return;
    }
    if ("hardLink" in scenario && process.platform === "win32") {
      t.skip("requires POSIX hard links to symlinks");
      return;
    }
    const f = fixture(t);
    const producer = f.app("fixture-library", 4501);
    const dependency = remote(producer, scenario.alias);
    const consumer = f.app("fixture-consumer", 4502, {
      consumeTypes: true,
      generateTypes: false,
      remotes: [dependency],
    });
    const other = localApp("fixture-other", consumer.folder, {
      consumeTypes: true,
      generateTypes: false,
      typesFolder: scenario.protectedFolder,
      remotes: [
        {
          alias: scenario.protectedAlias,
          name: "other",
          url: "https://fixture.example/mf-manifest.json",
        },
      ],
    });
    const physical = path.join(consumer.folder, scenario.physicalFolder);
    const installed = typeFile(other, scenario.protectedAlias);
    fs.mkdirSync(physical, { recursive: true });
    fs.writeFileSync(path.join(physical, "index.d.ts"), "previous");
    if ("link" in scenario) {
      const link = path.join(consumer.folder, scenario.link);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      if ("relativeTarget" in scenario) {
        fs.mkdirSync(path.join(consumer.folder, "@mf-types", scenario.alias, "nested"), {
          recursive: true,
        });
        fs.symlinkSync(scenario.relativeTarget, link, "dir");
      } else {
        fs.symlinkSync(path.join(consumer.folder, scenario.linkTarget), link, "junction");
      }
      if ("hardLink" in scenario) {
        execFileSync("ln", ["-P", link, path.join(path.dirname(link), "other-entry")]);
        fs.symlinkSync(link, path.join(consumer.folder, scenario.protectedFolder), "junction");
      }
    }
    const typeRoot = path.join(consumer.folder, consumer.typesFolder);
    if ("equivalentName" in scenario) {
      const existing = fs.lstatSync(path.join(typeRoot, scenario.equivalentName), { bigint: true });
      const alternate = fs.lstatSync(path.join(typeRoot, scenario.alias), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (alternate?.ino !== existing.ino || alternate.dev !== existing.dev) {
        t.skip("requires a filesystem with equivalent Unicode names");
        return;
      }
    }
    let deniedReads = 0;
    if ("denyList" in scenario) {
      const denied = fs.realpathSync.native(typeRoot);
      const readdir = fs.readdirSync;
      t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readdir>) => {
        if (args[0] === denied) {
          deniedReads++;
          throw Object.assign(new Error("cannot list fixture types folder"), { code: "EACCES" });
        }
        return readdir(...args);
      });
    }
    assert.equal(fs.readFileSync(installed, "utf8"), "previous");
    const archive = writeZip(path.join(producer.folder, "fixture.zip"), "new");
    const apps = [producer, consumer, other];
    serveZip(t, dependency.url, archive.zipPath);

    await assert.rejects(
      () =>
        installRemoteTypes(consumer, dependency, dependency.url, "", undefined, undefined, apps),
      /remote aliases share a types directory/,
    );
    assert.equal(fs.readFileSync(installed, "utf8"), "previous");

    const report = await rebuildAllTypes(f.context(apps), {
      ...unused,
      async generateLocalFederatedTypes() {
        return { ...archive, current: false, inputsFingerprint: null };
      },
    });
    assert.deepEqual(report.installed, []);
    assert.deepEqual(report.failed, [
      { app: consumer.name, reason: `remote aliases share a types directory: ${scenario.alias}` },
    ]);
    assert.equal(fs.readFileSync(installed, "utf8"), "previous");
    if ("denyList" in scenario) assert.ok(deniedReads > 0);
  });
}

test(
  "Fetch can replace one hard-linked alias entry without changing the others",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const producer = f.app("fixture-library", 4501);
    const dependency = remote(producer, "@fixture/widget");
    const related = [remote(producer, "@fixture/other"), remote(producer, "@library/widget")];
    const app = f.app("fixture-consumer", 4502, {
      consumeTypes: true,
      remotes: [dependency, ...related],
    });
    const types = path.join(app.folder, app.typesFolder);
    for (const scope of ["@fixture", "@library"]) {
      const backing = path.join(types, scope, "backing");
      fs.mkdirSync(backing, { recursive: true });
      fs.writeFileSync(path.join(backing, "index.d.ts"), scope);
    }
    const destination = path.join(types, dependency.alias);
    fs.symlinkSync("backing", destination, "dir");
    for (const { alias } of related)
      execFileSync("ln", ["-P", destination, path.join(types, alias)]);
    const archive = writeRemoteZip(path.join(producer.folder, "fixture.zip"), "new");
    serveZip(t, dependency.url, archive.zipPath);

    await installRemoteTypes(app, dependency, dependency.url, "");
    assert.equal(fs.readFileSync(typeFile(app, dependency.alias), "utf8"), "new");
    assert.equal(fs.readFileSync(typeFile(app, related[0].alias), "utf8"), "@fixture");
    assert.equal(fs.readFileSync(typeFile(app, related[1].alias), "utf8"), "@library");
  },
);

test("bulk rebuild preserves installed scoped types when another config owns their parent", async (t) => {
  const f = fixture(t);
  const producer = f.app("fixture-library", 4501);
  const scoped = f.app("fixture-scoped", 4502, {
    consumeTypes: true,
    generateTypes: false,
    remotes: [remote(producer, "@fixture/widget")],
  });
  const flat = localApp("fixture-flat", scoped.folder, {
    port: 4503,
    configFile: path.join(scoped.folder, "webpack.config.ts"),
    typesFolder: `./${scoped.typesFolder}`,
    consumeTypes: true,
    generateTypes: false,
    remotes: [remote(producer, "@fixture")],
  });
  const installed = typeFile(scoped, "@fixture/widget");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, "previous");

  const report = await rebuildAllTypes(f.context([flat, producer, scoped]), {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) =>
      writeZip(path.join(appDir, "dist", "@mf-types.zip"), "new"),
    ),
  });
  assert.deepEqual(report.rebuilt, [producer.name]);
  assert.deepEqual(report.installed, []);
  assert.deepEqual(
    report.failed.map(({ app }) => app),
    [flat.name, scoped.name],
  );
  for (const { reason } of report.failed)
    assert.match(reason, /remote aliases share a types directory/);
  assert.equal(fs.readFileSync(installed, "utf8"), "previous");
});

test("types verified against a staging manifest can be reused when staging is offline", async (t) => {
  const f = fixture(t);
  const catalog = f.app("catalog", 4501);
  const staging = "https://staging.example/catalog/";
  const url = `${staging}mf-manifest.json`;
  const zipUrl = `${staging}@mf-types.zip`;
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [{ alias: "catalog", name: catalog.name, url }],
  });
  const file = typeFile(shell, "catalog");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "staging types");
  const bytes = zipFixture([{ file: "index.d.ts", text: "staging types" }]);
  const link = { consumer: shell.name, alias: "catalog", remoteName: catalog.name, url };
  const book = createProbeBook();
  putLinkResult(book, {
    link,
    manifestReachable: true,
    buildVersion: null,
    zipUrl,
    zipHash: createHash("sha256").update(bytes).digest("hex"),
    zipMtime: null,
    exposes: [],
    shared: [],
  });
  let online = true;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    requests.push(String(input));
    if (!online) throw new Error("staging is offline");
    return new Response(bytes);
  });
  const apps = [shell, catalog];
  assert.equal(await verifyTypeInstalls(apps, [link], book, f.confirmations, new Map()), true);
  online = false;
  const confirmations = createConfirmationStore(f.confirmations.snapshot());
  const report = await rebuildAllTypes(f.context(apps, { confirmations }), {
    ...unused,
    installRemoteTypes,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      const types = appDir === shell.folder ? fs.readFileSync(file, "utf8") : "local catalog";
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), types);
    }),
  });
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["catalog", "shell"]);
  assert.deepEqual(requests, [zipUrl]);
});

test("types from a local substitute are replaced after its producer leaves the workspace", async (t) => {
  const f = fixture(t);
  const catalog = f.app("catalog", 4501);
  const dependency = remote(catalog);
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [dependency],
  });
  const file = typeFile(shell, "catalog");
  const link = {
    consumer: shell.name,
    alias: dependency.alias,
    remoteName: dependency.name,
    url: dependency.url,
  };
  const requests: string[] = [];
  const io: NonNullable<Parameters<typeof rebuildAllTypes>[1]> = {
    ...unused,
    async installRemoteTypes(_app, _dependency, manifestUrl) {
      requests.push(manifestUrl);
      fs.writeFileSync(file, "manifest types");
      return { zipHash: "manifest-zip", filesFingerprint: treeFingerprint(path.dirname(file)) };
    },
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      const types = appDir === catalog.folder ? "local-only types" : fs.readFileSync(file, "utf8");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), types);
    }),
  };
  const first = await rebuildAllTypes(f.context([catalog, shell]), io);
  assert.deepEqual(first.failed, []);
  assert.deepEqual(first.installed, [{ consumer: "shell", alias: "catalog" }]);
  assert.deepEqual(requests, []);
  assert.equal(f.confirmations.install(link)?.fromManifest, false);

  const confirmations = createConfirmationStore(f.confirmations.snapshot());
  const context = f.context([shell], { confirmations });
  const report = await rebuildAllTypes(context, io);
  assert.deepEqual(requests, [dependency.url]);
  assert.deepEqual(report.rebuilt, ["shell"]);
  assert.match(
    fs.readFileSync(path.join(shell.folder, "dist", "@mf-types.zip"), "utf8"),
    /manifest types/,
  );
  assert.equal(confirmations.install(link)?.fromManifest, true);
  assert.deepEqual((await rebuildAllTypes(context, io)).current, ["shell"]);
  assert.deepEqual(requests, [dependency.url]);
});

test("changing the external remote behind an alias replaces the previously installed types", async (t) => {
  const f = fixture(t);
  const url = "https://staging.example/catalog-v2/mf-manifest.json";
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [{ alias: "catalog", name: "catalog-v2", url }],
  });
  const file = typeFile(shell, "catalog");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "catalog-v1");
  const oldLink = {
    consumer: shell.name,
    alias: "catalog",
    remoteName: "catalog-v1",
    url: "https://staging.example/catalog-v1/mf-manifest.json",
  };
  f.confirmations.saveInstall(oldLink, treeFingerprint(path.dirname(file)), "old-zip", true);
  const confirmations = createConfirmationStore(f.confirmations.snapshot());
  const requests: string[] = [];
  const report = await rebuildAllTypes(f.context([shell], { confirmations }), {
    ...unused,
    async installRemoteTypes(_app, dependency, manifestUrl) {
      requests.push(manifestUrl);
      fs.writeFileSync(file, dependency.name);
      return { zipHash: "new-zip", filesFingerprint: treeFingerprint(path.dirname(file)) };
    },
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      assert.equal(fs.readFileSync(file, "utf8"), "catalog-v2");
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), "catalog-v2");
    }),
  });
  assert.deepEqual(requests, [url]);
  assert.deepEqual(report.rebuilt, ["shell"]);
  assert.equal(confirmations.install(oldLink), null);
});

test("a legacy alias snapshot reuses the record matching the configured remote and its files", async (t) => {
  const f = fixture(t);
  const url = "https://staging.example/catalog-a/mf-manifest.json";
  const shell = f.app("shell", 4502, {
    consumeTypes: true,
    remotes: [{ alias: "catalog", name: "catalog-a", url }],
  });
  const file = typeFile(shell, "catalog");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "current catalog-a");
  const current = {
    consumer: shell.name,
    alias: "catalog",
    remoteName: "catalog-a",
    url,
    filesFingerprint: treeFingerprint(path.dirname(file)),
    zipHash: "current-a",
  };
  // The old store kept A in its original position when it was reinstalled after B.
  const confirmations = createConfirmationStore({
    installs: [
      current,
      {
        ...current,
        remoteName: "catalog-b",
        url: "https://staging.example/catalog-b/mf-manifest.json",
        filesFingerprint: "old-b",
        zipHash: "old-b",
      },
    ],
    generations: [],
  });
  const restored = createConfirmationStore(confirmations.snapshot());
  const context = f.context([shell], { confirmations: restored });
  const io = {
    ...unused,
    generateLocalFederatedTypes: mockGeneration((appDir) => {
      return writeZip(path.join(appDir, "dist", "@mf-types.zip"), fs.readFileSync(file, "utf8"));
    }),
  };
  const report = await rebuildAllTypes(context, io);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["shell"]);
  assert.match(
    fs.readFileSync(path.join(shell.folder, "dist", "@mf-types.zip"), "utf8"),
    /current catalog-a/,
  );

  fs.writeFileSync(file, "unconfirmed catalog-a");
  const changed = await rebuildAllTypes(context, io);
  assert.deepEqual(changed.failed, [{ app: "shell", reason: "unexpected HTTP request" }]);
  assert.deepEqual(changed.current, []);
});

test("the built-in generator calls a Rsbuild config function with the discovery environment", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("catalog", 4501);
  const envKey = "MF_DASHBOARD_TEST_GENERATION_MODE";
  const original = process.env[envKey];
  fs.writeFileSync(path.join(folder, ".env.development"), `${envKey}=base\n`);
  fs.writeFileSync(
    path.join(folder, ".env.development.local"),
    `${envKey}=local\nNODE_ENV=development\n`,
  );
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(
    path.join(folder, "rsbuild.config.cjs"),
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
const fs = require("node:fs");
module.exports = ({ command, env, envMode }) => {
  if ((command !== "build" && command !== "dev") || env !== "development" || envMode !== "development")
    throw new Error("unexpected Rsbuild config parameters");
  fs.writeFileSync("config-command.txt", command);
  return { plugins: [pluginModuleFederation({
    name: "catalog",
    exposes: { "./index": "./index.ts" },
    dts: { generateTypes: process.env.${envKey} === "local" ? true : false }
  })] };
};
`,
  );
  installGeneratorFixture(
    folder,
    `
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([
  Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(process.env.${envKey})
]));
`,
  );
  const app = readAppFolder(folder, "development", "catalog");
  assert.ok(app?.generateTypes);
  assert.equal(fs.existsSync(path.join(folder, "config-command.txt")), false);
  const report = await rebuildAllTypes(f.context([app]));
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["catalog"]);
  assert.equal(fs.readFileSync(path.join(folder, "config-command.txt"), "utf8"), "build");
  assert.equal(
    fs
      .readFileSync(path.join(folder, "dist", "@mf-types.zip"))
      .subarray(4)
      .toString(),
    "local",
  );
  assert.equal(process.env[envKey], original);
});

test("bulk generation uses the selected script environment and rebuilds when it changes", async (t) => {
  const f = fixture(t);
  const { name, folder } = f.app("fixture-profile", 4653);
  const envKey = "MF_DASHBOARD_TEST_VARIANT";
  const original = process.env[envKey];
  fs.writeFileSync(
    path.join(folder, "package.json"),
    JSON.stringify({
      scripts: {
        first: `cross-env ${envKey}=first rsbuild dev --env-mode fixture.profile`,
        second: `cross-env ${envKey}=second rsbuild dev --env-mode fixture.profile`,
      },
    }),
  );
  fs.writeFileSync(
    path.join(folder, ".env.fixture.profile"),
    `${envKey}=fallback\nMF_DASHBOARD_TEST_APP=${name}\n`,
  );
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(
    path.join(folder, "rsbuild.config.cjs"),
    `const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
    module.exports = ({ envMode }) => {
      if (envMode !== "fixture.profile") throw new Error("wrong generation profile");
      return { plugins: [pluginModuleFederation({
        name: process.env.MF_DASHBOARD_TEST_APP,
        exposes: { "./index": "./index.ts" }, dts: { generateTypes: true, consumeTypes: false }
      })] };
    };`,
  );
  installGeneratorFixture(
    folder,
    `fs.mkdirSync("dist", { recursive: true });
    fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([
      Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(process.env.${envKey})
    ]));`,
  );
  const run = (start: string) => {
    const [app] = loadKnownApps(
      [{ name: "workspace", path: folder }],
      { [name]: { path: ".", scripts: { start } } },
      "development",
    );
    assert.equal(app?.name, name);
    return rebuildAllTypes(f.context([app]));
  };
  const archive = () =>
    fs
      .readFileSync(path.join(folder, "dist", "@mf-types.zip"))
      .subarray(4)
      .toString();
  const first = await run("first");
  assert.deepEqual(first.failed, []);
  assert.deepEqual(first.rebuilt, [name]);
  assert.equal(archive(), "first");
  assert.deepEqual((await run("first")).current, [name]);

  const second = await run("second");
  assert.deepEqual(second.failed, []);
  assert.deepEqual(second.rebuilt, [name]);
  assert.equal(archive(), "second");
  assert.equal(process.env[envKey], original);
});

test("a timed-out generator ignores unrelated IPC messages and stops before the rebuild continues", async (t) => {
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, text) => messages.push(text) });
  const f = fixture(t);
  const stalled = f.app("catalog", 4501);
  const independent = f.app("reports", 4502);
  const consumer = f.app("shell", 4503, {
    generateTypes: false,
    consumeTypes: true,
    remotes: [remote(stalled)],
  });
  const timeoutMs = 1_500;
  const pidFile = path.join(stalled.folder, "generator-pid");
  for (const app of [stalled, independent]) {
    const hook =
      app === stalled
        ? `afterGenerate() {
             require("node:fs").writeFileSync("generator-pid", String(process.pid));
             const unrelated = { prepareMs: 999999, inputsMs: 999999, compileMs: 999999, zipMs: 999999 };
             process.send({ progress: true, timings: unrelated });
             process.send({ kind: "mf-dashboard.generation-progress", timings: {
               ...unrelated, prepareMs: "unexpected-config-text",
             } });
             process.send({ kind: "mf-dashboard.generation-progress", timings: unrelated,
               activePhase: "unknown",
             });
             return new Promise(resolve => setTimeout(resolve, 5000));
           }`
        : "";
    const configFile = path.join(app.folder, "rsbuild.config.cjs");
    fs.writeFileSync(
      configFile,
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "${app.name}",
  exposes: { "./index": "./index.ts" },
  dts: { generateTypes: { compilerInstance: "tsgo", ${hook} } }
})] };
`,
    );
    app.buildConfigFile = configFile;
    installGeneratorFixture(
      app.folder,
      `
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, 1]));
`,
    );
  }

  const report = await rebuildAllTypes(
    f.context([consumer, independent, stalled], {
      log,
      progress(name) {
        if (name === independent.name) {
          const pid = Number(fs.readFileSync(pidFile, "utf8"));
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
      },
    }),
    {
      ...unused,
      generateLocalFederatedTypes: (input, _timeout, onFailureTimings) =>
        generateLocalFederatedTypes(
          input,
          input.name === stalled.name ? timeoutMs : undefined,
          onFailureTimings,
        ),
    },
  );
  assert.deepEqual(report.failed, [
    { app: "catalog", reason: `Type generation timed out after ${timeoutMs} ms` },
  ]);
  assert.deepEqual(report.skipped, [
    { app: "shell", reason: "Dependency catalog could not be updated" },
  ]);
  assert.deepEqual(report.installed, []);
  assert.deepEqual(report.rebuilt, ["reports"]);
  assert.equal(f.confirmations.generation(stalled.name), null);
  const failure =
    messages.find(
      (line) => line.startsWith("types.rebuild.all.app") && line.includes("app=catalog "),
    ) ?? "";
  assert.match(
    failure,
    /status=failed.*prepareGenerationMs=\d+ inputsMs=\d+ compileMs=[1-9]\d* zipMs=0 queueMs=\d+ processMs=\d+/,
  );
  assert.doesNotMatch(failure, /999999|unexpected-config-text/);
});

test("phase timings stay bounded when a timed-out generator's config replaces Date.now", async (t) => {
  const { name, folder } = fixture(t).app("catalog", 4501);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    configFile,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
Date.now = () => 0;
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { "./index": "./index.ts" }, dts: true
})] };
`,
  );
  installGeneratorFixture(folder, "await new Promise(resolve => setTimeout(resolve, 5000));");
  const timeoutMs = 1_500;
  const captured: GenerationTimings[] = [];
  await assert.rejects(
    generateLocalFederatedTypes(
      { appDir: folder, name, configFile, envMode: "development", workspaceFingerprint: "fixture" },
      timeoutMs,
      (timings) => captured.push(timings),
    ),
    new RegExp(`Type generation timed out after ${timeoutMs} ms`),
  );
  assert.equal(captured.length, 1);
  const [timings] = captured;
  assert.ok(
    timings.compileMs > 0 && timings.compileMs <= timings.processMs,
    JSON.stringify(timings),
  );
  assert.equal(timings.zipMs, 0);
});

test(
  "cancelling an active type generator stops its process and keeps the previous ZIP",
  { skip: process.platform === "win32" },
  async (t) => {
    const { name, folder } = fixture(t).app("catalog", 4501);
    const configFile = path.join(folder, "rsbuild.config.cjs");
    fs.writeFileSync(
      configFile,
      `
    const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
    module.exports = { plugins: [pluginModuleFederation({
      name: "catalog", exposes: { "./index": "./index.ts" }, dts: true
    })] };`,
    );
    const record = path.join(folder, "generator-pid");
    installGeneratorFixture(
      folder,
      `
    fs.writeFileSync(${JSON.stringify(record)}, String(process.pid));
    await new Promise(() => setInterval(() => {}, 1000));`,
    );
    const { zipPath } = writeZip(path.join(folder, "dist", "@mf-types.zip"), "previous types");
    const previous = fs.readFileSync(zipPath);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const completion = assert.rejects(
      generateLocalFederatedTypes(
        {
          appDir: folder,
          name,
          configFile,
          envMode: "development",
          workspaceFingerprint: "fixture",
        },
        6000,
        undefined,
        controller.signal,
      ),
      (error) => error === controller.signal.reason,
    );
    for (let attempt = 0; attempt < 200 && !fs.existsSync(record); attempt++) await delay(20);
    const pid = Number(fs.readFileSync(record, "utf8"));
    controller.abort();
    await completion;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(fs.readFileSync(zipPath), previous);
  },
);

test("cancelling a parallel build drains active apps, skips queued apps and persists completed work", async (t) => {
  const f = fixture(t);
  const apps = ["alpha", "beta", "gamma", "omega"].map((name, i) => f.app(name, 4600 + i));
  const controller = new AbortController();
  t.after(() => controller.abort());
  let onActive = () => {};
  const active = new Promise<void>((resolve) => {
    onActive = resolve;
  });
  const waiting: string[] = [];
  const statuses = new Map<string, string>();
  const persist = t.mock.fn();
  const build = rebuildAllTypes(
    f.context(apps, {
      signal: controller.signal,
      buildConcurrency: 2,
      status: (updates) => {
        for (const { app, status } of updates) statuses.set(app, status);
      },
      persist,
    }),
    {
      ...unused,
      async generateLocalFederatedTypes(input, _timeoutMs, _timings, signal) {
        assert.equal(signal, controller.signal);
        if (input.name === "alpha")
          return mockGeneration((folder) =>
            writeZip(path.join(folder, "dist", "@mf-types.zip"), "alpha types"),
          )(input);
        waiting.push(input.name);
        if (waiting.length === 2) onActive();
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        throw new Error("expected cancellation");
      },
    },
  );
  await Promise.race([active, build]);
  controller.abort();
  const report = await build;
  assert.deepEqual(waiting.sort(), ["beta", "gamma"]);
  assert.deepEqual(report.rebuilt, ["alpha"]);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(
    [statuses.get("beta"), statuses.get("gamma"), statuses.get("omega")],
    ["cancelled", "cancelled", "queued"],
  );
  assert.ok(f.confirmations.generation("alpha"));
  assert.equal(persist.mock.callCount(), 1);
});

test(
  "cancelling while Rsbuild reads its config removes the capture directory",
  { skip: process.platform === "win32" },
  async (t) => {
    const { name, folder } = fixture(t).app("catalog", 4501);
    const configFile = path.join(folder, "rsbuild.config.cjs");
    const record = path.join(folder, "capture-path");
    fs.writeFileSync(
      configFile,
      `module.exports = async () => {
    require("node:fs").writeFileSync(${JSON.stringify(record)}, globalThis.__mfFixturePluginAlias);
    await new Promise(() => setInterval(() => {}, 1000));
  };`,
    );
    installGeneratorFixture(folder, "");
    const controller = new AbortController();
    t.after(() => controller.abort());
    const completion = assert.rejects(
      generateLocalFederatedTypes(
        {
          appDir: folder,
          name,
          configFile,
          envMode: "development",
          workspaceFingerprint: "fixture",
        },
        6000,
        undefined,
        controller.signal,
      ),
      (error) => error === controller.signal.reason,
    );
    for (let attempt = 0; attempt < 200 && !fs.existsSync(record); attempt++) await delay(20);
    const capture = fs.readFileSync(record, "utf8");
    assert.ok(fs.existsSync(capture));
    controller.abort();
    await completion;
    assert.equal(fs.existsSync(path.dirname(capture)), false);
  },
);

test("a failed process stop during cancellation preserves its error and completed confirmations", async (t) => {
  const f = fixture(t);
  const alpha = f.app("alpha", 4600);
  const consumer = f.app("consumer", 4601, {
    consumeTypes: true,
    remotes: [
      { name: "external", alias: "external", url: "http://localhost:4602/mf-manifest.json" },
    ],
  });
  const controller = new AbortController();
  const stopFailure = new Error("Could not stop shell process tree");
  const report = createRebuildAllReport();
  let finishing = false;
  const persist = t.mock.fn(() => assert.equal(finishing, true));
  await assert.rejects(
    rebuildAllTypes(
      f.context([alpha, consumer], {
        signal: controller.signal,
        report,
        persist,
        onFinishing: () => {
          finishing = true;
        },
      }),
      {
        ...unused,
        generateLocalFederatedTypes: mockGeneration((folder) =>
          writeZip(path.join(folder, "dist", "@mf-types.zip"), "alpha types"),
        ),
        async installRemoteTypes() {
          controller.abort();
          throw stopFailure;
        },
      },
    ),
    (error) => error === stopFailure,
  );
  assert.deepEqual(report.failed, [{ app: "consumer", reason: stopFailure.message }]);
  assert.ok(f.confirmations.generation("alpha"));
  assert.equal(persist.mock.callCount(), 1);
});

test("partial DTS options propagate SDK generation errors and keep explicit overrides", async (t) => {
  const f = fixture(t);
  const { name, folder } = f.app("fixture-generator", 53943);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  const zipPath = path.join(folder, "dist", "@mf-types.zip");
  writeZip(zipPath, "previous declarations");
  const previousArchive = fs.readFileSync(zipPath);
  const error =
    'Declaration emit failed #TYPE-001\nargs: {"cmd":"fixture-compiler --project types.json"}';
  installGeneratorFixture(
    folder,
    `
const { abortOnError, compileInChildProcess, compilerInstance, tsConfigPath } = dtsManagerOptions.remote;
if (compilerInstance !== "fixture-compiler" || tsConfigPath !== "types.json") {
  throw new Error("configured compiler options were lost");
}
if (abortOnError && !compileInChildProcess) throw new Error(${JSON.stringify(error)});
`,
  );

  const rebuild = (flags: string) => {
    fs.writeFileSync(
      configFile,
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "${name}", exposes: { "./index": "./index.ts" },
  dts: { generateTypes: { compilerInstance: "fixture-compiler", tsConfigPath: "types.json" ${flags} } }
})] };
`,
    );
    const app = readAppFolder(folder, "development");
    assert.ok(app);
    return rebuildAllTypes(f.context([app]));
  };

  const report = await rebuild("");
  assert.deepEqual(report.failed, [{ app: name, reason: error }]);
  for (const flags of [", abortOnError: false", ", compileInChildProcess: true"]) {
    const overridden = await rebuild(flags);
    assert.deepEqual(overridden.failed, [
      { app: name, reason: `generation did not write the types ZIP: ${zipPath}` },
    ]);
  }
  assert.deepEqual(fs.readFileSync(zipPath), previousArchive);
  assert.equal(f.confirmations.generation(name), null);
});

test("invalid DTS generation options reach SDK validation", async (t) => {
  const { name, folder } = fixture(t).app("fixture-invalid-dts", 53944);
  const configFile = path.join(folder, "rsbuild.config.cjs");
  installGeneratorFixture(folder, 'throw new Error("unexpected generation");');
  for (const value of ['"false"', "null", "0"]) {
    fs.writeFileSync(
      configFile,
      `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "${name}", exposes: { "./index": "./index.ts" }, dts: { generateTypes: ${value} }
})] };
`,
    );
    await assert.rejects(
      generateLocalFederatedTypes({
        appDir: folder,
        name,
        configFile,
        envMode: "development",
        env: {},
        workspaceFingerprint: "fixture",
      }),
      /Unexpected type for mfOptions\.dts\.generateTypes/,
    );
  }
});

test("single rebuild generates in a child, checks the published ZIP and logs the tree rebuild decision", async (t) => {
  const port = 53945;
  const app = fixture(t).app("fixture-published-dts", port);
  const { name, folder } = app;
  const configFile = path.join(folder, "rsbuild.config.cjs");
  const zipPath = path.join(folder, "dist", "@mf-types.zip");
  const bytes = [0x50, 0x4b, 3, 4, 1];
  fs.writeFileSync(
    configFile,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { server: { port: ${port} }, plugins: [pluginModuleFederation({
  name: process.env.MF_DASHBOARD_TEST_PUBLISHED_NAME, exposes: { "./index": "./index.ts" }, dts: { generateTypes: { compilerInstance: 'tspc' } }
})] };
`,
  );
  installGeneratorFixture(
    folder,
    `
if (process.pid === ${process.pid}) throw new Error("generation ran in the host process");
fs.mkdirSync(${JSON.stringify(path.dirname(zipPath))}, { recursive: true });
fs.writeFileSync(${JSON.stringify(zipPath)}, Buffer.from(${JSON.stringify(bytes)}));
`,
  );
  const manifestPath = "/fixture/manifest.json";
  const origin = `http://127.0.0.1:${port}`;
  const zipUrl = `${origin}/fixture/@mf-types.zip`;
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof globalThis.fetch>[0]) => {
      if (String(input) === origin + manifestPath) {
        return Response.json({ metaData: { publicPath: "auto", types: { zip: "@mf-types.zip" } } });
      }
      assert.equal(String(input), zipUrl);
      return new Response(Uint8Array.from(bytes));
    },
  );
  assert.deepEqual(
    await generateFederatedTypes({
      appDir: folder,
      name,
      configFile,
      envMode: "development",
      env: { MF_DASHBOARD_TEST_PUBLISHED_NAME: name },
      port: null,
      manifestPath,
    }),
    { zipPath, zipHash: createHash("sha256").update(Uint8Array.from(bytes)).digest("hex"), zipUrl },
  );
  assert.equal(fetch.mock.callCount(), 2);

  const hostApiFlag = process.env[TSPC_API_ENV];
  delete process.env[TSPC_API_ENV];
  t.after(() => {
    if (hostApiFlag === undefined) delete process.env[TSPC_API_ENV];
    else process.env[TSPC_API_ENV] = hostApiFlag;
  });
  const messages: string[] = [];
  const log = createLogger({
    enabled: (level) => level === "debug",
    write: (_, line) => messages.push(line),
  });
  const published = new Map();
  await rebuildTypes(name, {
    apps: [
      {
        ...app,
        configFile,
        manifestPath,
        launchEnvironment: {
          envMode: "development",
          env: { MF_DASHBOARD_TEST_PUBLISHED_NAME: name, [TSPC_API_ENV]: "true" },
        },
      },
    ],
    book: createProbeBook(),
    confirmations: createConfirmationStore(),
    published,
    experimentalTspcApi: true,
    settings: { "mf-dashboard.scripts.start": "dev", rebuildCommand: "", envMode: "development" },
    refetchCommand: () => "",
    persist() {},
    rebuilt() {},
    log,
  });
  assert.ok(published.has(name));
  assert.ok(
    messages.includes(
      `types.rebuild.tspc-api app=${name} settingEnabled=true decision=isolated-mode-required hostEnvPresent=false hostEnabled=false workerEnvPresent=true workerEnabled=true`,
    ),
  );
});

test("the built-in generator installs the archive from the active Rsbuild plugin", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("catalog", 4501);
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(path.join(folder, "preview.ts"), "preview");
  const configFile = path.join(folder, "rsbuild.config.cjs");
  const config = `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
const catalog = pluginModuleFederation({
  name: "catalog", exposes: { "./index": "./index.ts" }, dts: { generateTypes: true }
});
const preview = pluginModuleFederation({
  name: "preview", exposes: { "./preview": "./preview.ts" }, dts: { generateTypes: true }
});
module.exports = { server: { port: 4501 }, plugins: [catalog] };
`;
  fs.writeFileSync(configFile, config);
  installGeneratorFixture(
    folder,
    `
const [exposed] = Object.values(dtsManagerOptions.remote.moduleFederationConfig.exposes);
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([
  Buffer.from([0x50, 0x4b, 3, 4]), fs.readFileSync(exposed)
]));
`,
  );
  const app = readAppFolder(folder, "development", "catalog");
  assert.equal(app?.name, "catalog");
  const shell = f.app("shell", 4502, {
    generateTypes: false,
    consumeTypes: true,
    remotes: [remote(app)],
  });
  const report = await rebuildAllTypes(f.context([app, shell]));
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["catalog"]);
  assert.equal(fs.readFileSync(typeFile(shell, "catalog"), "utf8"), "catalog");

  fs.writeFileSync(configFile, config.replace("plugins: [catalog]", "plugins: [preview]"));
  const changed = await rebuildAllTypes(f.context([app, shell]));
  assert.deepEqual(changed.rebuilt, []);
  assert.match(
    changed.failed[0]?.reason ?? "",
    /could not read Module Federation options for catalog/,
  );
  assert.equal(fs.readFileSync(typeFile(shell, "catalog"), "utf8"), "catalog");
});

test("the built-in generator loads a separate federation config and uses the Rsbuild output", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("catalog", 4501);
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(
    path.join(folder, "module-federation.config.js"),
    `
const { createModuleFederationConfig } = require("@module-federation/rsbuild-plugin");
module.exports = createModuleFederationConfig({
  name: "catalog", exposes: { "./index": "./index.ts" }, dts: { generateTypes: true }
});
`,
  );
  const configFile = path.join(folder, "rsbuild.config.cjs");
  fs.writeFileSync(
    configFile,
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
const federation = require("./module-federation.config");
module.exports = { output: { distPath: { root: "build/types" } }, plugins: [pluginModuleFederation(federation)] };
`,
  );
  installGeneratorFixture(
    folder,
    `
fs.mkdirSync("build/types", { recursive: true });
fs.writeFileSync("build/types/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, 1]));
`,
  );
  const app = readAppFolder(folder, "development", "catalog");
  assert.ok(app?.generateTypes);
  assert.equal(app.buildConfigFile, configFile);
  const report = await rebuildAllTypes(f.context([app]));
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["catalog"]);
  assert.equal(
    f.confirmations.generation("catalog")?.local?.zipPath,
    path.join(folder, "build/types/@mf-types.zip"),
  );
});

test("third-party extraction rebuilds declarations outside the compiler program", async (t) => {
  const f = fixture(t);
  const { folder } = f.app("catalog", 4501);
  const declaration = path.join(folder, "node_modules", "shared", "unused.d.ts");
  fs.mkdirSync(path.dirname(declaration), { recursive: true });
  fs.writeFileSync(declaration, "first third-party types");
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(path.join(folder, "index.ts"), "export const value = 1;");
  fs.writeFileSync(
    path.join(folder, "rsbuild.config.cjs"),
    `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog",
  exposes: { "./index": "./index.ts" },
  dts: { generateTypes: { extractThirdParty: true } }
})] };
`,
  );
  installGeneratorFixture(
    folder,
    `
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([
  Buffer.from([0x50, 0x4b, 3, 4]), fs.readFileSync(${JSON.stringify(declaration)})
]));
`,
  );
  const app = readAppFolder(folder, "development", "catalog");
  assert.ok(app?.generateTypes);
  const context = f.context([app]);
  assert.deepEqual((await rebuildAllTypes(context)).rebuilt, ["catalog"]);
  fs.writeFileSync(declaration, "updated third-party types");
  const report = await rebuildAllTypes(context);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.rebuilt, ["catalog"]);
  assert.equal(f.confirmations.generation("catalog")?.local, undefined);
  assert.match(
    fs.readFileSync(path.join(folder, "dist", "@mf-types.zip"), "utf8"),
    /updated third-party types/,
  );
});

test("renaming an expose invalidates the archive even when the compiler files match", async (t) => {
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, text) => messages.push(text) });
  const f = fixture(t);
  const { folder } = f.app("catalog", 4501);
  const exposes = path.join(folder, "exposes.json");
  const setAlias = (name: string) =>
    fs.writeFileSync(exposes, JSON.stringify({ [name]: "./index.ts" }));
  setAlias("./first");
  fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
  fs.writeFileSync(path.join(folder, "index.ts"), "export const value = 1;");
  fs.writeFileSync(
    path.join(folder, "rsbuild.config.cjs"),
    `
const fs = require("node:fs");
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog",
  exposes: JSON.parse(fs.readFileSync("exposes.json", "utf8")),
  dts: { generateTypes: true }
})] };
`,
  );
  installGeneratorFixture(
    folder,
    `
const [name] = Object.keys(dtsManagerOptions.remote.moduleFederationConfig.exposes);
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/@mf-types.zip", Buffer.concat([
  Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(name)
]));
`,
  );
  const app = readAppFolder(folder, "development", "catalog");
  assert.ok(app?.hasExposes);
  const context = f.context([app], { log });
  assert.deepEqual((await rebuildAllTypes(context)).rebuilt, ["catalog"]);
  assert.deepEqual((await rebuildAllTypes(context)).current, ["catalog"]);
  const phases = messages.filter((line) => line.startsWith("types.rebuild.all.app"));
  assert.match(phases[0], /status=rebuilt.*compileMs=\d+ zipMs=\d+/);
  assert.match(phases[1], /status=cached.*compileMs=0 zipMs=\d+/);
  setAlias("./second");
  assert.deepEqual((await rebuildAllTypes(context)).rebuilt, ["catalog"]);
  assert.match(fs.readFileSync(path.join(folder, "dist", "@mf-types.zip"), "utf8"), /\.\/second/);
});

test("a custom build uses the config ZIP, honors an override and rejects an unchanged old archive", async (t) => {
  const f = fixture(t);
  const seed = f.app("catalog", 4501);
  const config = `
    import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
    export default {
      output: { distPath: { root: "ignored-for-types" } },
      plugins: [pluginModuleFederation({ name: "catalog", exposes: { "./index": "./index.ts" },
        dts: { generateTypes: { outputDir: "types-output", typesFolder: "catalog-types" } } })]
    };
  `;
  fs.writeFileSync(seed.configFile, config);
  const app = discoverSource(config, seed.configFile, {});
  assert.ok(app);
  const expected = path.join(app.folder, "types-output", "catalog-types.zip");
  let target = expected;
  let shouldWrite = true;
  const script = path.join(app.folder, "build.cjs");
  fs.writeFileSync(script, 'module.exports = "types v1"');
  const calls: string[] = [];
  const context = f.context([app], { rebuildCommand: "npm run build" });
  const io = {
    ...unused,
    async generateLocalFederatedTypes() {
      throw new Error("unexpected built-in generation");
    },
    async runRebuildCommand(_app: LocalApp, command: string) {
      calls.push(command);
      if (shouldWrite) writeZip(target, fs.readFileSync(script, "utf8"));
    },
  };
  assert.deepEqual((await rebuildAllTypes(context, io)).rebuilt, ["catalog"]);
  assert.equal(f.confirmations.generation("catalog")?.local?.zipPath, expected);
  target = path.join(app.folder, "override", "artifact.zip");
  const overridden = { ...context, zipPathOverride: () => "override/artifact.zip" };
  assert.deepEqual((await rebuildAllTypes(overridden, io)).rebuilt, ["catalog"]);
  assert.equal(f.confirmations.generation("catalog")?.local?.zipPath, target);

  fs.writeFileSync(script, 'module.exports = "types v2"');
  assert.deepEqual((await rebuildAllTypes(overridden, io)).rebuilt, ["catalog"]);
  assert.match(fs.readFileSync(target, "utf8"), /types v2/);

  shouldWrite = false;
  const failed = await rebuildAllTypes(overridden, io);
  assert.deepEqual(failed.rebuilt, []);
  assert.match(failed.failed[0]?.reason ?? "", /generation did not write the types ZIP/);
  assert.deepEqual(calls, ["npm run build", "npm run build", "npm run build", "npm run build"]);
});

test("the ZIP path follows a statically resolved bundler output", () => {
  const file = path.resolve("example", "rspack.config.ts");
  const config = `
    import { resolve } from "node:path";
    import { ModuleFederationPlugin } from "@module-federation/enhanced/rspack";
    export default {
      output: { path: resolve(__dirname, "build", "client") },
      plugins: [new ModuleFederationPlugin({ name: "catalog", dts: true, exposes: { "./index": "./index.ts" } })]
    };
  `;
  const app = discoverSource(config, file, {});
  assert.equal(
    app?.generatedZipPath,
    path.join(path.dirname(file), "build", "client", "@mf-types.zip"),
  );
  const dynamic = discoverSource(
    config.replace('resolve(__dirname, "build", "client")', "getOutputDir()"),
    file,
    {},
  );
  assert.equal(dynamic?.generatedZipPath, null);
});

test("built-in DTS generation skips the SDK's post-compile lookup when no hook needs it", async (t) => {
  const modes = [
    { name: "direct core", entry: "direct" },
    { name: "child core", child: true, entry: "child" },
    { name: "afterGenerate", child: true, hook: true, entry: "api\nhook" },
    { name: "custom implementation", implementation: true, entry: "api" },
    { name: "missing child export", child: true, missingChild: true, entry: "api" },
    { name: "missing core", missingCore: true, entry: "api" },
    { name: "failed core generation", fail: true, entry: "direct" },
  ];
  for (const mode of modes) {
    await t.test(mode.name, async (t) => {
      const f = fixture(t);
      const { folder } = f.app("catalog", 4700);
      const sdk = path.join(folder, "node_modules/@module-federation/dts-plugin");
      const write = path.join(folder, "write-types.cjs");
      fs.writeFileSync(
        write,
        `
const fs = require("node:fs");
module.exports = ({ remote }, entry) => {
  if (remote.compileInChildProcess !== ${mode.child === true} ||
      remote.compilerInstance !== "fixture-compiler") {
    throw new Error("Normalized SDK options were lost");
  }
  fs.appendFileSync("sdk-entries", entry + "\\n");
  if (${mode.fail === true} && entry === "direct") throw new Error("Core emit failed");
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/@mf-types.zip", Buffer.from([0x50, 0x4b, 3, 4, 116]));
};
`,
      );
      installGeneratorFixture(
        folder,
        `require(${JSON.stringify(write)})(dtsManagerOptions, "api");`,
      );
      const core = path.join(sdk, "core.js");
      if (mode.missingCore) fs.rmSync(core);
      else
        fs.appendFileSync(
          core,
          `
const emit = require(${JSON.stringify(write)});
exports.generateTypes = async options => emit(options, "direct");
${mode.missingChild ? "" : 'exports.generateTypesInChildProcess = async options => emit(options, "child");'}
`,
        );
      fs.writeFileSync(
        path.join(folder, "rsbuild.config.cjs"),
        `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { "./index": "./index.ts" },
  dts: { generateTypes: {
    compilerInstance: "fixture-compiler",
    compileInChildProcess: ${mode.child === true},
    ${mode.hook ? 'afterGenerate() { require("node:fs").appendFileSync("sdk-entries", "hook\\n"); },' : ""}
    ${mode.implementation ? 'implementation: "./custom.js",' : ""}
  } }
})] };
`,
      );
      const app = readAppFolder(folder, "development", "catalog");
      assert.ok(app);
      const report = await rebuildAllTypes(f.context([app], { useBuildCache: false }));
      assert.deepEqual(
        report.failed,
        mode.fail ? [{ app: app.name, reason: "Core emit failed" }] : [],
      );
      assert.deepEqual(report.rebuilt, mode.fail ? [] : [app.name]);
      assert.equal(fs.readFileSync(path.join(folder, "sdk-entries"), "utf8"), mode.entry + "\n");
    });
  }
});

test("the built-in generator separates the DTS compiler process from plugin and ZIP work", async (t) => {
  for (const mode of [
    "direct",
    "SDK worker",
    "unrelated command",
    "frozen archive",
    "frozen SDK builtins",
    "frozen native realpath",
    "frozen TypeScript sys",
    "failed archive",
    "debug disabled",
  ]) {
    await t.test(mode, async (t) => {
      const f = fixture(t);
      const { folder } = f.app("catalog", 4701);
      fs.writeFileSync(path.join(folder, "tsconfig.json"), '{"files":["index.ts"]}');
      fs.writeFileSync(
        path.join(folder, "rsbuild.config.cjs"),
        `
const { pluginModuleFederation } = require("@module-federation/rsbuild-plugin");
module.exports = { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { "./index": "./index.ts" },
  dts: { generateTypes: {
    afterGenerate: Object.assign(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      require("node:fs").writeFileSync("after-generate", "");
    }, { call: null })
  } }
})] };
`,
      );
      const script = path.join(folder, "fork-generate-dts.cjs");
      const sdk = path.join(
        folder,
        "node_modules/@module-federation/dts-plugin/dist/expose-rpc-fixture.cjs",
      );
      fs.mkdirSync(path.dirname(sdk), { recursive: true });
      fs.writeFileSync(
        sdk,
        `
const fs = require("node:fs/promises");
const { realpathSync, writeFileSync } = require("node:fs");
const AdmZip = require("adm-zip");
const inspectTypes = (checkFailure = false) => {
  if (${mode === "SDK worker" || mode === "frozen SDK builtins"}) {
    const { execFileSync } = require("node:child_process");
    for (const option of ["--showConfig", "--listFilesOnly"]) {
      execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 15)", "--", option]);
    }
  }
  const appRequire = require("module").createRequire(require("node:path").resolve("package.json"));
  const ts = appRequire("typescript");
  ts.readConfigFile();
  ts.parseJsonConfigFileContent();
  const { readFile } = ts.sys;
  if (checkFailure) {
    require("node:assert/strict").throws(() => ts.createProgram(true), /fixture scan failed/);
    if (ts.sys.readFile !== readFile) throw new Error("System method was not restored on failure");
  }
  ts.createProgram();
  if (ts.sys.readFile !== readFile) throw new Error("System method was not restored on success");
  if (!realpathSync.native("index.ts").endsWith("index.ts")) throw new Error("Missing input");
};
module.exports = async (compile) => {
  inspectTypes(${mode === "direct"});
  await fs.cp("index.ts", "copied-types");
  await new Promise(resolve => setTimeout(resolve, 20));
  await compile();
  await new Promise(resolve => setTimeout(resolve, 20));
  const declarations = "dist/@mf-types";
  await fs.mkdir(declarations, { recursive: true });
  const archive = new AdmZip();
  archive.addLocalFolder(declarations);
  await archive.writeZipPromise("dist/@mf-types.zip");
  writeFileSync("dist/@mf-types.d.ts", "export {};");
  await fs.rm(declarations, { force: true, recursive: true });
  await new Promise(resolve => setTimeout(resolve, 20));
};
module.exports.inspectTypes = inspectTypes;
`,
      );
      fs.appendFileSync(
        path.join(path.dirname(folder), "node_modules/adm-zip/index.js"),
        `
module.exports = class extends module.exports {
  constructor(bytes) {
    super(bytes ?? Buffer.alloc(0));
    if (${mode === "frozen archive"} && bytes === undefined) {
      this.addLocalFolder = this.addLocalFolder.bind(this);
      this.writeZipPromise = this.writeZipPromise.bind(this);
      Object.freeze(this);
    }
  }
  addLocalFolder(folder) {
    if (!fs.statSync(folder).isDirectory()) throw new Error("Missing declarations");
  }
  async writeZipPromise(file) {
    await new Promise(resolve => setTimeout(resolve, 20));
    if (${mode === "failed archive"}) throw new Error("Cannot write SDK ZIP");
    fs.writeFileSync(file, Buffer.from([80, 75, 3, 4, 116]));
  }
};
`,
      );
      const project =
        mode === "unrelated command"
          ? "tsconfig.json"
          : "node_modules/.federation/tsconfig.0123456789abcdef0123456789abcdef.json";
      fs.writeFileSync(
        script,
        `
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { resolve } = require("node:path");
const fs = require("node:fs");
async function compile() {
  await promisify(execFile)(process.execPath, ["-e", "setTimeout(() => {}, 30)", "--", "--project", resolve(${JSON.stringify(project)})]);
  if (fs.existsSync("hold-sdk")) {
    fs.writeFileSync("compiler-finished", "");
    await new Promise(resolve => setTimeout(resolve, 30000));
  }
}
module.exports = compile;
if (require.main === module) {
  const releaseReply = new Promise(resolve => process.once("message", resolve));
  setTimeout(() => process.exit(1), 10000).unref();
  Promise.all([require(${JSON.stringify(sdk)})(compile), releaseReply]).then(
    () => process.send({ done: true }, () => process.disconnect()),
    () => process.exit(1)
  );
}
`,
      );
      installGeneratorFixture(
        folder,
        `
const file = ${JSON.stringify(script)};
if (${mode === "SDK worker"}) {
  const { fork } = require("node:child_process");
  const { createInterface } = require("node:readline");
  await new Promise((resolve, reject) => {
    const child = fork(file, {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      serialization: "advanced"
    });
    child.once("error", reject);
    child.once("close", () => reject(new Error("SDK worker exited before replying")));
    const timingPipe = child.stdio[4];
    if (!timingPipe) {
      child.kill();
      reject(new Error("Missing SDK timing pipe"));
      return;
    }
    // Let the worker reply only after its timing has arrived on the separate pipe.
    const timings = createInterface({ input: timingPipe });
    timings.once("error", reject);
    timings.once("line", () => child.send("release", error => { if (error) reject(error); }));
    child.once("message", message => {
      if (message?.done !== true) {
        child.kill();
        reject(new Error("Unexpected SDK worker message"));
      } else {
        fs.writeFileSync("sdk-compiler-ms", String(message.mfDashboardCompilerProcessMs));
        resolve();
      }
    });
  });
} else {
  await require(${JSON.stringify(sdk)})(require(file));
}
require(${JSON.stringify(sdk)}).inspectTypes();
`,
      );
      fs.writeFileSync(
        path.join(folder, "node_modules/typescript/index.js"),
        `
const slow = (ms = 12) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (const name of ["readConfigFile", "parseJsonConfigFileContent"])
  Object.defineProperty(exports, name, { get: () => slow });
const sys = {
  readFile(file, encoding) {
    if (this !== sys || encoding !== "utf8") throw new Error("Invalid readFile call");
    slow(3);
    return file;
  },
  directoryExists(dir) {
    if (this !== sys) throw new Error("Invalid directoryExists call");
    slow(3);
    return dir !== "unresolved";
  },
};
exports.sys = ${mode === "frozen TypeScript sys"} ? Object.freeze(sys) : sys;
Object.defineProperty(exports, "createProgram", {
  get: () => (fail) => {
    for (const file of ["first.d.ts", "first.d.ts", "second.d.ts"])
      if (sys.readFile(file, "utf8") !== file) throw new Error("Invalid readFile result");
    for (const dir of ["types", "unresolved", "unresolved"])
      if (sys.directoryExists(dir) !== (dir === "types")) throw new Error("Invalid directoryExists result");
    if (fail) throw new Error("fixture scan failed");
  },
});
`,
      );
      fs.appendFileSync(
        path.join(folder, "node_modules/@module-federation/dts-plugin/index.js"),
        `
if (${mode === "frozen SDK builtins"}) {
  Object.freeze(require("node:fs"));
  Object.freeze(require("node:fs/promises"));
  Object.freeze(require("node:module"));
  Object.defineProperty(require("node:child_process"), "execFileSync", {
    configurable: false, writable: false
  });
}
if (${mode === "frozen native realpath"}) Object.freeze(require("node:fs").realpathSync);
require(${JSON.stringify(sdk)});
`,
      );
      const app = readAppFolder(folder, "development", "catalog");
      assert.ok(app);
      const messages: string[] = [];
      const log = createLogger({
        enabled: (level) => mode !== "debug disabled" || level !== "debug",
        write: (_level, line) => messages.push(line),
      });
      const report = await rebuildAllTypes(f.context([app], { log, useBuildCache: false }));
      const line = messages.find((message) => message.startsWith("types.rebuild.all.app")) ?? "";
      const overlap = messages.find((message) =>
        message.startsWith("types.rebuild.dts.read-overlap "),
      );
      const overlapCategories = messages.filter((message) =>
        message.startsWith("types.rebuild.dts.read-overlap.category "),
      );
      if (mode === "direct" || mode === "SDK worker") {
        assert.match(overlap ?? "", /apps=1 reads=2 distinctPaths=2 sharedPaths=0 repeatedReads=0/);
        assert.equal(overlapCategories.length, 3);
        for (const category of ["node_modules", "source", "@mf-types"])
          assert.ok(
            overlapCategories.some((line) =>
              line.includes(
                `category=${category} sharedPaths=0 repeatedReads=0 repeatedReadMs=0 matchingReads=0 matchingReadMs=0 changedReads=0 changedReadMs=0`,
              ),
            ),
          );
      }
      if (["debug disabled", "unrelated command", "frozen TypeScript sys"].includes(mode)) {
        assert.equal(overlap, undefined);
        assert.deepEqual(overlapCategories, []);
      }
      const metric = (name: string) => {
        const match = new RegExp(`\\bdts${name}=(\\d+)`).exec(line);
        assert.ok(match, line);
        return Number(match[1]);
      };
      const timing = (phase: string) => metric(`${phase}Ms`);
      if (["debug disabled", "unrelated command", "frozen SDK builtins"].includes(mode)) {
        assert.doesNotMatch(line, /\bdts(?:CreateProgram|ListFilesOnly)\w+=/);
      } else {
        const programs = mode === "direct" ? 2 : 1;
        const cli = mode === "SDK worker";
        assert.equal(metric("CreateProgramCalls"), programs);
        const programMs = timing("CreateProgram");
        assert.ok(programMs >= programs * 10, line);
        if (cli) assert.equal(metric("ListFilesOnlyCalls"), 1);
        else assert.doesNotMatch(line, /\bdtsListFilesOnly/);
        const listMs = cli ? timing("ListFilesOnly") : 0;
        if (cli) assert.ok(listMs >= 10, line);
        assert.ok(Math.abs(timing("DependencyScanBeforeCompiler") - programMs - listMs) <= 1, line);
        if (mode === "frozen TypeScript sys") {
          assert.doesNotMatch(line, /\bdtsCreateProgram(?:ReadFile|DirectoryExists)\w+=/);
        } else {
          for (const method of ["ReadFile", "DirectoryExists"]) {
            assert.equal(metric(`CreateProgram${method}UniquePaths`), 2 * programs);
            assert.equal(metric(`CreateProgram${method}RepeatedCalls`), programs);
            assert.ok(timing(`CreateProgram${method}Unique`) >= 4 * programs, line);
            assert.ok(timing(`CreateProgram${method}Repeated`) >= 2 * programs, line);
          }
          assert.doesNotMatch(line, /first\.d\.ts|second\.d\.ts|unresolved/);
        }
      }
      if (mode === "failed archive") {
        assert.match(report.failed[0]?.reason ?? "", /Cannot write SDK ZIP/);
        assert.deepEqual(report.rebuilt, []);
        assert.ok(timing("BeforeCompiler") >= 20, line);
        assert.ok(timing("CreateZip") >= 15, line);
        assert.doesNotMatch(line, /\bdts(?:AfterZip|AfterGenerate|Cleanup|ApiTypesWrite)Ms=/);
        return;
      }
      assert.deepEqual(report.failed, []);
      assert.deepEqual(report.rebuilt, [app.name]);
      assert.ok(fs.existsSync(path.join(folder, "after-generate")));
      if (mode === "debug disabled") {
        assert.doesNotMatch(line, /\bdts(?!PluginOther)\w+Ms=/);
        return;
      }
      assert.ok(timing("AfterGenerate") >= 15, line);
      if (mode === "frozen SDK builtins" || mode === "frozen native realpath") {
        assert.ok(timing("BeforeCompiler") >= 20, line);
        assert.ok(timing("AfterZip") >= 30, line);
        assert.doesNotMatch(line, /\bdtsRealpath(?:BeforeCompiler|AfterZip)Ms=/);
        if (mode === "frozen SDK builtins")
          assert.doesNotMatch(
            line,
            /\bdts(?:(?:TsConfig|DependencyScan)(?:BeforeCompiler|AfterZip)|RemoteTypesCopy|ApiTypesWrite|Cleanup)Ms=/,
          );
        else {
          timing("TsConfigBeforeCompiler");
          timing("ApiTypesWrite");
        }
        return;
      }
      if (mode === "unrelated command") {
        assert.doesNotMatch(
          line,
          /\bdts(?:TsConfigBeforeCompiler|DependencyScanBeforeCompiler|RealpathBeforeCompiler|RemoteTypesCopy)Ms=/,
        );
      } else {
        assert.ok(timing("TsConfigBeforeCompiler") >= 10, line);
        assert.ok(timing("DependencyScanBeforeCompiler") >= 10, line);
        timing("RealpathBeforeCompiler");
        timing("RemoteTypesCopy");
      }
      const archiveProfile =
        messages.find((message) => message.startsWith("types.archive.verify.profile")) ?? "";
      assert.match(archiveProfile, /app=catalog indexRequested=false zipBytes=\d+/);
      assert.match(archiveProfile, /openMs=\d+ tempDirMs=\d+ extractMs=\d+/);
      assert.match(archiveProfile, /\btreeCheckMs=\d+/);
      assert.match(archiveProfile, /\bfiles=1\b/);
      assert.match(archiveProfile, /\bcleanupMs=\d+/);
      assert.doesNotMatch(archiveProfile, /\b(?:readFilesMs|indexMs)=/);
      assert.match(line, /\bzipPrepareMs=\d+/);
      assert.doesNotMatch(line, /\bzipPublishMs=/);
      if (mode === "frozen archive") {
        assert.match(line, /\bcompilerProcessMs=[1-9]\d*/);
        assert.ok(timing("BeforeCompiler") >= 20, line);
        assert.doesNotMatch(
          line,
          /\bdts(?:Declarations|CreateZip|Cleanup|AfterZip|ApiTypesWrite|TsConfigAfterZip|DependencyScanAfterZip|RealpathAfterZip)Ms=/,
        );
        return;
      }
      assert.match(line, /\bdtsCleanupMs=\d+/);
      timing("ApiTypesWrite");
      assert.ok(timing("TsConfigAfterZip") >= 10, line);
      assert.ok(timing("DependencyScanAfterZip") >= 10, line);
      timing("RealpathAfterZip");
      assert.ok(timing("AfterZip") >= 45, line);
      if (mode === "SDK worker") {
        const zipToWorkerReplyMs = timing("ZipToWorkerReply");
        assert.ok(zipToWorkerReplyMs >= 15, line);
        assert.ok(timing("AfterZip") + 2 >= zipToWorkerReplyMs + timing("AfterGenerate"), line);
      } else assert.doesNotMatch(line, /\bdtsZipToWorkerReplyMs=/);
      const dtsCreateZipMs = Number(/\bdtsCreateZipMs=(\d+)/.exec(line)?.[1]);
      assert.ok(dtsCreateZipMs >= 15, line);
      if (mode === "unrelated command") {
        assert.doesNotMatch(
          line,
          /\b(compilerProcessMs|dtsPluginOtherMs|dtsDeclarationsMs|dtsBeforeCompilerMs)=/,
        );
      } else {
        const compileMs = Number(/\bcompileMs=(\d+)/.exec(line)?.[1]);
        const compilerProcessMs = Number(/\bcompilerProcessMs=(\d+)/.exec(line)?.[1]);
        const dtsPluginOtherMs = Number(/\bdtsPluginOtherMs=(\d+)/.exec(line)?.[1]);
        const dtsDeclarationsMs = Number(/\bdtsDeclarationsMs=(\d+)/.exec(line)?.[1]);
        assert.ok(compilerProcessMs >= 25, line);
        assert.ok(dtsDeclarationsMs >= 15, line);
        assert.ok(timing("BeforeCompiler") >= 30, line);
        assert.ok(dtsPluginOtherMs >= dtsDeclarationsMs + dtsCreateZipMs, line);
        if (mode === "SDK worker") {
          const workerCompilerMs = Number(
            fs.readFileSync(path.join(folder, "sdk-compiler-ms"), "utf8"),
          );
          assert.equal(compilerProcessMs, workerCompilerMs);
        }
        assert.ok(dtsPluginOtherMs >= 15, line);
        assert.equal(compilerProcessMs + dtsPluginOtherMs, compileMs);

        fs.writeFileSync(path.join(folder, "hold-sdk"), "");
        const finished = path.join(folder, "compiler-finished");
        const controller = new AbortController();
        let cancelledTimings: GenerationTimings | undefined;
        let timingOnWire: number | undefined;
        const fork = childProcess.fork;
        const mockFork =
          mode === "direct"
            ? t.mock.method(childProcess, "fork", (...args: Parameters<typeof fork>) => {
                const child = fork(...args);
                child.prependListener("message", (message) => {
                  if (
                    isRecord(message) &&
                    message.kind === "mf-dashboard.compiler-timing" &&
                    typeof message.compilerProcessMs === "number"
                  ) {
                    timingOnWire = message.compilerProcessMs;
                    controller.abort();
                  }
                });
                return child;
              })
            : undefined;
        if (mockFork) syncBuiltinESMExports();
        const cancelled = assert.rejects(
          generateLocalFederatedTypes(
            {
              appDir: folder,
              name: app.name,
              configFile: app.configFile,
              envMode: "development",
              workspaceFingerprint: "cancel-profile",
              cacheBypass: "cache-disabled",
            },
            undefined,
            (timings) => {
              cancelledTimings = timings;
            },
            controller.signal,
          ),
          { name: "AbortError" },
        );
        try {
          if (mockFork) {
            for (let i = 0; i < 250 && !controller.signal.aborted; i++) await delay(20);
            assert.ok(controller.signal.aborted);
          } else {
            for (let i = 0; i < 250 && !fs.existsSync(finished); i++) await delay(20);
            assert.ok(fs.existsSync(finished));
            await delay(50);
            controller.abort();
          }
          await cancelled;
          const { compilerProcessMs, compileMs } = cancelledTimings ?? {};
          assert.ok(compilerProcessMs !== undefined && compilerProcessMs >= 25);
          if (mockFork) assert.equal(compilerProcessMs, timingOnWire);
          else assert.ok(compileMs !== undefined && compileMs >= compilerProcessMs + 30);
        } finally {
          controller.abort();
          try {
            await cancelled;
          } finally {
            mockFork?.mock.restore();
            if (mockFork) syncBuiltinESMExports();
          }
        }
      }
    });
  }
});

test("Rebuild All logs phase timings for each microfrontend", async (t) => {
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, text) => messages.push(text) });
  const f = fixture(t);
  const app = f.app("catalog", 4701);
  fs.writeFileSync(path.join(app.folder, "tsconfig.json"), '{"files":["index.ts"]}');
  app.tsconfig = path.join(app.folder, "tsconfig.json");
  const timings = {
    prepareMs: 11,
    inputsMs: 22,
    inputCompilerMs: 9,
    inputHashMs: 5,
    compileMs: 33,
    zipMs: 7,
    queueMs: 4,
    processMs: 55,
  };
  const report = await rebuildAllTypes(
    { ...f.context([app]), log, fingerprintInputs: async () => "fixture" },
    {
      ...unused,
      async generateLocalFederatedTypes() {
        return {
          ...writeZip(path.join(app.folder, "dist", "@mf-types.zip"), "types"),
          inputsFingerprint: "fixture",
          current: false,
          timings,
        };
      },
    },
  );
  assert.deepEqual(report.rebuilt, ["catalog"]);
  const line = messages.find((message) => message.startsWith("types.rebuild.all.app")) ?? "";
  assert.match(line, /app=catalog status=rebuilt/);
  assert.match(line, /inputCompilerMs=9 inputHashMs=5/);
  assert.match(line, /durationMs=\d+/);
  assert.match(line, /verifyBeforePublishMs=0 verifyAfterGenerationMs=\d+/);
  assert.match(
    line,
    /installLocalMs=\d+ installRemoteMs=\d+ prepareMs=\d+ generateMs=\d+ verifyMs=\d+/,
  );
  assert.match(
    line,
    /prepareGenerationMs=11 inputsMs=22 compileMs=33 zipMs=7 queueMs=4 processMs=55/,
  );
  const plan = messages.find((message) => message.startsWith("types.rebuild.all.plan")) ?? "";
  assert.match(plan, /apps=1/);
  assert.match(plan, /durationMs=\d+/);

  messages.length = 0;
  const failed = await rebuildAllTypes(
    { ...f.context([app]), log, fingerprintInputs: async () => "fixture" },
    {
      ...unused,
      async generateLocalFederatedTypes() {
        throw new Error("generation failed");
      },
    },
  );
  assert.equal(failed.rebuilt.length, 0);
  assert.equal(failed.failed.length, 1);
  const failure = messages.find((message) => message.startsWith("types.rebuild.all.app"));
  assert.match(failure ?? "", /app=catalog status=failed/);
  assert.match(failure ?? "", /generateMs=\d+/);
  assert.match(
    messages.find((message) => message.startsWith("types.rebuild.all.failed")) ?? "",
    /app=catalog/,
  );
});
