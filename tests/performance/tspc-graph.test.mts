import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { verifyArchiveBytes } from "../../src/entities/federated-types/lib/archive.ts";
import { tspcZipEmitFailure } from "../../src/features/rebuild-types/lib/compiler-inputs.ts";
import { compilerProgramProbe } from "../../src/features/rebuild-types/lib/compiler-program-probe.ts";
import { generateLocalFederatedTypes } from "../../src/features/rebuild-types/lib/generate.mts";
import { prepareGeneration } from "../../src/features/rebuild-types/lib/load-project.ts";
import {
  tspcOutputFingerprint,
  verifyTspcDeclarations,
} from "../../src/features/rebuild-types/lib/tspc-zip-cache.ts";
import type { LocalGenerationInput } from "../../src/features/rebuild-types/models/generate.ts";
import { noLog } from "../../src/shared/config/logging.ts";
import type { LogFields } from "../../src/shared/models/logging.ts";
import { DiagnosticError } from "../../src/shared/models/diagnostic-error.ts";

function sdkProject(t: TestContext, toolchain = process.argv[2]) {
  assert.ok(toolchain, "Pass the tspc A/B toolchain workspace as the first argument");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-zip-")));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.symlinkSync(
    fs.realpathSync.native(path.resolve(toolchain, "node_modules")),
    path.join(root, "node_modules"),
    "dir",
  );
  const appDir = path.join(root, "catalog");
  const src = path.join(appDir, "src");
  const configFile = path.join(appDir, "rsbuild.config.ts");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(appDir, "package.json"), '{"name":"catalog","private":true}');
  return { appDir, src, configFile };
}

function customBuildInfoProject(
  t: TestContext,
  compilerInstance: string,
  exposes: Record<string, string>,
  {
    moduleSuffixes,
    ...options
  }: {
    moduleSuffixes?: string[];
    rootDir?: string;
    jsx?: string;
    module?: string;
    moduleResolution?: string;
  } = {},
) {
  const { appDir, src, configFile } = sdkProject(t);
  const buildInfo = path.join(appDir, "custom.tsbuildinfo");
  if (moduleSuffixes) {
    const config = JSON.stringify({ compilerOptions: { moduleSuffixes } });
    fs.writeFileSync(
      path.join(appDir, "tsconfig.base.json"),
      compilerInstance.startsWith("tsc") ? Buffer.from("\uFEFF" + config, "utf16le") : config,
    );
  }
  fs.writeFileSync(
    path.join(appDir, "tsconfig.json"),
    JSON.stringify({
      ...(moduleSuffixes && { extends: "./tsconfig.base.json" }),
      compilerOptions: {
        types: [],
        rootDir: ".",
        target: "es2022",
        tsBuildInfoFile: buildInfo,
        ...options,
      },
      include: ["src"],
    }),
  );
  // Exercise both the inline observer and the SDK worker's IPC reply.
  const compileInChildProcess = compilerInstance.startsWith("tspc");
  const generateTypes = { compilerInstance, compileInChildProcess };
  const name = "catalog";
  const setExposes = (entries: Record<string, string>) => {
    const mf = { name, exposes: entries, dts: { generateTypes } };
    fs.writeFileSync(
      configFile,
      `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default { plugins: [pluginModuleFederation(${JSON.stringify(mf)})] };`,
    );
  };
  setExposes(exposes);
  const generate = () =>
    generateLocalFederatedTypes({
      appDir,
      configFile,
      name,
      envMode: "development",
      workspaceFingerprint: "same",
      cacheBypass: "forced-rebuild",
      buildArchiveIndex: compileInChildProcess ? true : undefined,
    });
  return { appDir, src, buildInfo, setExposes, generate };
}

test("SDK ZIP validation allows TS exposes alongside excluded MDX and Markdown files", async (t) => {
  const { appDir, src, generate } = customBuildInfoProject(t, "tsc", {
    ".": "./src/index.ts",
    "./docs": "./src/hello.mdx",
    "./readme": "./src/intro.md",
  });
  fs.writeFileSync(path.join(src, "index.ts"), "export default 1;");
  fs.writeFileSync(path.join(src, "hello.mdx"), "# Hello");
  fs.writeFileSync(path.join(src, "intro.md"), "# Introduction");
  const result = await generate();
  assert.equal(result.cacheReason, "forced-rebuild");
  assert.equal(result.inputsFingerprint, null);
  const entries = await verifyArchiveBytes(
    fs.readFileSync(result.zipPath),
    appDir,
    async (_, files) => files.map(({ name }) => name).sort(),
  );
  assert.deepEqual(entries, ["compiled-types/src/index.d.ts", "index.d.ts"]);
});

test("SDK ZIP validation respects a directory expose with a trailing slash beside a same-name file", async (t) => {
  const { src, generate } = customBuildInfoProject(t, "tsc", { ".": "./src/panel/" });
  fs.mkdirSync(path.join(src, "panel"));
  fs.writeFileSync(path.join(src, "panel.ts"), "export default 'other';");
  fs.writeFileSync(path.join(src, "panel", "index.ts"), "export default 'panel';");
  const result = await generate();
  assert.equal(result.cacheReason, "forced-rebuild");
});

for (const compiler of ["tsc", "tspc"]) {
  const suffixOption = "--moduleSuffixes .native,";
  for (const { request, source, moduleSuffixes, args, accessor } of [
    { request: "./model", source: "model" },
    { request: "./model.mdx", source: "model.mdx" },
    { request: "./model", source: "model.native", moduleSuffixes: [".native", ""] },
    { request: "./model", source: "model.native", args: suffixOption },
    { request: "./model.mdx", source: "model.mdx.native", args: suffixOption },
    { request: "./model", source: "model.native", args: "@build.args" },
    { request: "./model.mdx", source: "model.mdx.native", args: "@build.args" },
    { request: "./field", source: "field", accessor: true },
  ]) {
    const command = args ? `${compiler} ${args}` : compiler;
    const feature = accessor ? " and accessor" : "";
    test(`SDK ZIP validation requires ${source}.d.ts for ${request} with custom ${command} build info${feature}`, async (t) => {
      const { appDir, src, buildInfo, generate } = customBuildInfoProject(
        t,
        command,
        { ".": "./src/index.ts" },
        { moduleSuffixes },
      );
      if (args === "@build.args") fs.writeFileSync(path.join(appDir, "build.args"), suffixOption);
      fs.writeFileSync(
        path.join(src, "index.ts"),
        accessor
          ? `export { default as field } from '${request}'; export default class Model { accessor x: number = 1; }`
          : `export { default } from '${request}'; export type { Model } from '${request}';`,
      );
      fs.writeFileSync(
        path.join(src, source + ".ts"),
        "export interface Model { name: string }; export default function create(): Model { return { name: 'ok' } }",
      );
      const result = await generate();
      assert.equal(result.cacheReason, "forced-rebuild");
      assert.equal(result.inputsFingerprint, null);
      const declaration = source + ".d.ts";
      const complete = await verifyArchiveBytes(
        fs.readFileSync(result.zipPath),
        appDir,
        async (_, files) => files.some(({ name }) => name === "compiled-types/src/" + declaration),
      );
      assert.equal(complete, true);
      const state = fs.readFileSync(buildInfo);
      const declarations = path.join(appDir, "dist/@mf-types/compiled-types/src");
      const entry = fs.readFileSync(path.join(declarations, "index.d.ts"), "utf8");
      assert.ok(entry.includes(`from '${request}'`) || entry.includes(`from "${request}"`));
      if (accessor) assert.match(entry, /accessor x: number/);
      fs.unlinkSync(path.join(declarations, declaration));
      await assert.rejects(
        generate(),
        (error) =>
          error instanceof DiagnosticError &&
          error.details.reason === "archive-invalid" &&
          error.message.includes("missing declaration") &&
          error.message.includes(declaration),
      );
      assert.deepEqual(fs.readFileSync(buildInfo), state);
    });
  }

  for (const swap of [false, true]) {
    test(`SDK ZIP validation rejects a stale ${compiler} entry when exposes are ${swap ? "swapped" : "replaced"}`, async (t) => {
      const { appDir, src, setExposes, generate } = customBuildInfoProject(t, compiler, {
        ".": "./src/index.ts",
        "./next": "./src/model.mdx",
      });
      fs.writeFileSync(path.join(src, "index.ts"), "export default 'old' as const;");
      fs.writeFileSync(path.join(src, "model.mdx.ts"), "export default 'new' as const;");
      const result = await generate();
      const dir = path.join(appDir, "dist/@mf-types");
      assert.equal(result.inputsFingerprint, null);
      assert.match(
        fs.readFileSync(path.join(dir, "index.d.ts"), "utf8"),
        /compiled-types\/src\/index/,
      );
      // The SDK can leave the old entry in place when incremental emit skips the new target.
      fs.unlinkSync(path.join(dir, "compiled-types/src/model.mdx.d.ts"));
      setExposes({ ".": "./src/model.mdx", ...(swap && { "./next": "./src/index.ts" }) });
      await assert.rejects(
        generate(),
        (error) => error instanceof DiagnosticError && error.details.reason === "archive-invalid",
      );
    });
  }
}

function invalidArchive(error: unknown): boolean {
  return error instanceof DiagnosticError && error.details.reason === "archive-invalid";
}

for (const stale of [false, true]) {
  const scenario = stale
    ? "rejects a stale .native.d.ts after adding .ts"
    : "prefers .ts over .native.tsx";
  test(`SDK ZIP validation ${scenario}`, async (t) => {
    const { appDir, src, generate } = customBuildInfoProject(
      t,
      stale ? "tspc --moduleSuffixes .native," : "tsc @build.args",
      { ".": "./src/index.ts" },
      { jsx: "react-jsx" },
    );
    fs.writeFileSync(path.join(appDir, "build.args"), "--moduleSuffixes .native,");
    fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './model.mdx';");
    fs.writeFileSync(path.join(src, "model.mdx.native.tsx"), "export default 1;");
    if (stale) await generate();
    fs.writeFileSync(path.join(src, "model.mdx.ts"), "export default 2;");
    // Both extensions produce .d.ts, so a retained native file shadows the new output.
    if (stale) return assert.rejects(generate(), invalidArchive);
    const result = await generate();
    const entries = await verifyArchiveBytes(
      fs.readFileSync(result.zipPath),
      appDir,
      async (_, files) => files.map(({ name }) => name).filter((name) => name.includes("model")),
    );
    assert.deepEqual(entries, ["compiled-types/src/model.mdx.d.ts"]);
  });
}

test("SDK ZIP validation prefers .native.tsx over .ts for an explicit .jsx import", async (t) => {
  const { appDir, src, generate } = customBuildInfoProject(
    t,
    "tsc @build.args",
    { ".": "./src/index.ts" },
    { jsx: "react-jsx" },
  );
  fs.writeFileSync(path.join(appDir, "build.args"), "--moduleSuffixes .native,");
  fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './model.jsx';");
  fs.writeFileSync(path.join(src, "model.ts"), "export default 2;");
  fs.writeFileSync(path.join(src, "model.native.tsx"), "export default 1;");
  await generate();
  fs.unlinkSync(path.join(appDir, "dist/@mf-types/compiled-types/src/model.native.d.ts"));
  await assert.rejects(generate(), invalidArchive);
});

for (const mode of ["clean", "stale", "implicit CommonJS"] as const) {
  const stale = mode !== "clean";
  const implicit = mode === "implicit CommonJS";
  const scenario = stale ? "rejects a stale JS declaration" : "prefers index.ts over .native.js";
  test(`SDK ZIP validation ${scenario} with Node10 resolution (${mode})`, async (t) => {
    const { appDir, src, generate } = customBuildInfoProject(
      t,
      stale ? "tspc @build.args" : "tsc @build.args",
      { ".": "./src/index.ts" },
      { module: "ESNext", moduleResolution: implicit ? undefined : "node" },
    );
    const flags =
      (implicit ? "--module commonjs " : "") + "--moduleSuffixes .native, --checkJs true";
    fs.writeFileSync(path.join(appDir, "build.args"), flags);
    fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './model.mdx';");
    fs.writeFileSync(path.join(src, "model.mdx.native.js"), "export default 1;");
    if (stale) await generate();
    fs.mkdirSync(path.join(src, "model.mdx"));
    fs.writeFileSync(path.join(src, "model.mdx/index.ts"), "export default 2;");
    if (stale) return assert.rejects(generate(), invalidArchive);
    await generate();
    fs.unlinkSync(path.join(appDir, "dist/@mf-types/compiled-types/src/model.mdx/index.d.ts"));
    await assert.rejects(generate(), invalidArchive);
  });
}

for (const scenario of [
  "plain .ts",
  "removed .native.ts",
  "removed .native.ts with inherited suffixes",
  "added .ts beside .native.tsx",
]) {
  test(`SDK ZIP validation resolves a linked directory with ${scenario}`, async (t) => {
    const addPlain = scenario === "added .ts beside .native.tsx";
    const inherited = scenario.endsWith("inherited suffixes");
    const { appDir, src, generate } = customBuildInfoProject(
      t,
      inherited ? "tspc" : addPlain ? "tspc @build.args" : "tsc @build.args",
      { ".": "./src/index.ts" },
      {
        rootDir: "..",
        jsx: "react-jsx",
        module: "ESNext",
        moduleResolution: "Bundler",
        moduleSuffixes: inherited ? [".native", ""] : undefined,
      },
    );
    if (!inherited) fs.writeFileSync(path.join(appDir, "build.args"), "--moduleSuffixes .native,");
    fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './linked/model.mdx';");
    const shared = path.resolve(appDir, "../shared");
    fs.mkdirSync(shared);
    fs.symlinkSync(shared, path.join(src, "linked"), "dir");
    const plain = path.join(shared, "model.mdx.ts");
    const native = path.join(shared, addPlain ? "model.mdx.native.tsx" : "model.mdx.native.ts");
    if (!addPlain) fs.writeFileSync(plain, "export default 2;");
    if (scenario !== "plain .ts") fs.writeFileSync(native, "export default 1;");
    await generate();
    if (scenario === "plain .ts") {
      fs.unlinkSync(
        path.join(appDir, "dist/@mf-types/compiled-types/catalog/src/linked/model.mdx.d.ts"),
      );
    } else if (addPlain) fs.writeFileSync(plain, "export default 2;");
    else fs.unlinkSync(native);
    await assert.rejects(generate(), invalidArchive);
  });
}

for (const native of [false, true]) {
  const link = native ? "model.native" : "model.mdx";
  test(`SDK ZIP validation requires the file symlink's own ${link}.d.ts without CLI overrides`, async (t) => {
    const { appDir, src, generate } = customBuildInfoProject(
      t,
      native ? "tspc" : "tsc",
      { ".": "./src/index.ts" },
      native ? { moduleSuffixes: [".native", ""] } : {},
    );
    const request = native ? "./model" : "./model.mdx";
    fs.writeFileSync(path.join(src, "index.ts"), `export { default } from '${request}';`);
    if (native) {
      fs.writeFileSync(path.join(src, "model.ts"), "export default 1;");
      await generate();
    }
    fs.writeFileSync(path.join(src, "target.ts"), "export default 2;");
    fs.symlinkSync("target.ts", path.join(src, link + ".ts"));
    await generate();
    const output = path.join(appDir, "dist/@mf-types/compiled-types/src");
    if (native) assert.ok(fs.existsSync(path.join(output, "model.d.ts")));
    fs.unlinkSync(path.join(output, link + ".d.ts"));
    await assert.rejects(generate(), invalidArchive);
  });
}

test("SDK ZIP validation requires a TSX dependency enabled only by --jsx in a response file", async (t) => {
  const { appDir, src, generate } = customBuildInfoProject(
    t,
    "tsc @build.args",
    { ".": "./src/index.ts" },
    { module: "ESNext", moduleResolution: "Bundler" },
  );
  fs.writeFileSync(path.join(appDir, "build.args"), "--jsx preserve");
  fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './model.mdx';");
  fs.writeFileSync(path.join(src, "model.mdx.tsx"), "export default 1;");
  await generate();
  fs.unlinkSync(path.join(appDir, "dist/@mf-types/compiled-types/src/model.mdx.d.ts"));
  await assert.rejects(
    generate(),
    (error) =>
      error instanceof DiagnosticError &&
      error.details.reason === "archive-invalid" &&
      error.message.includes("model.mdx.d.ts"),
  );
});

test("SDK ZIP validation allows ambient SVG, WASM and worker imports with loader queries", async (t) => {
  const { src, generate } = customBuildInfoProject(
    t,
    "tsc",
    { ".": "./src/index.ts" },
    { module: "ESNext", moduleResolution: "Bundler" },
  );
  fs.writeFileSync(path.join(src, "icon.svg"), "<svg/>");
  fs.writeFileSync(path.join(src, "asset.wasm"), "");
  fs.writeFileSync(path.join(src, "worker.ts"), "export {};");
  fs.writeFileSync(
    path.join(src, "ambient.d.ts"),
    `declare module '*?url' { const url: string; export default url; }
     declare module '*?worker' { const worker: new () => Worker; export default worker; }`,
  );
  fs.writeFileSync(
    path.join(src, "index.ts"),
    `
    export { default } from './icon.svg?url';
    export { default as wasm } from './asset.wasm?url';
    export { default as worker } from './worker.ts?worker';
  `,
  );
  await generate();
});

for (const scenario of ["index.ts", "index.native.ts", "linked directory", "inherited suffixes"]) {
  test(`SDK ZIP validation distinguishes shared CSS Modules from TypeScript with ${scenario}`, async (t) => {
    const linked = scenario === "linked directory";
    const inherited = scenario === "inherited suffixes";
    const issuer = scenario === "index.native.ts" ? scenario : "index.ts";
    const { appDir, src, generate } = customBuildInfoProject(
      t,
      inherited ? "tspc" : "tsc @build.args",
      { ".": "./src/index.ts" },
      {
        rootDir: "..",
        module: "ESNext",
        moduleResolution: "Bundler",
        moduleSuffixes: inherited ? [".native", ""] : undefined,
      },
    );
    const shared = path.resolve(appDir, "../shared");
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(appDir, "build.args"), "--moduleSuffixes .native,");
    if (linked) fs.symlinkSync("../../shared", path.join(src, "linked"), "dir");
    const request = linked ? "./linked" : "../../shared";
    fs.writeFileSync(path.join(src, "index.ts"), `export { default } from '${request}';`);
    fs.writeFileSync(
      path.join(src, "ambient.d.ts"),
      "declare module '*.module.css' { const styles: Record<string, string>; export default styles; }",
    );
    if (issuer !== "index.ts") fs.writeFileSync(path.join(shared, "index.ts"), "export default 0;");
    fs.writeFileSync(path.join(shared, issuer), "export { default } from './styles.module.css';");
    fs.writeFileSync(path.join(shared, "styles.module.css"), ".button {}");
    await generate();
    const typed = path.join(shared, "styles.module.css.native.ts");
    fs.writeFileSync(typed, "export default 1;");
    await generate();
    const emitted = path.join(
      appDir,
      "dist/@mf-types/compiled-types/shared/styles.module.css.native.d.ts",
    );
    // Both a missing output and an orphaned declaration must invalidate the ZIP.
    fs.unlinkSync(scenario === "index.ts" ? emitted : typed);
    await assert.rejects(generate(), invalidArchive);
  });
}

test("SDK ZIP validation resolves a sibling directory index with CLI suffixes", async (t) => {
  const { appDir, src, generate } = customBuildInfoProject(
    t,
    "tspc --moduleSuffixes .native,",
    { ".": "./src/index.ts" },
    { rootDir: "..", module: "ESNext", moduleResolution: "Bundler" },
  );
  const shared = path.resolve(appDir, "../shared");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, "index.ts"), "export default 1;");
  fs.writeFileSync(path.join(src, "index.ts"), "export { default } from '../../shared';");
  await generate();
  fs.unlinkSync(path.join(appDir, "dist/@mf-types/compiled-types/shared/index.d.ts"));
  await assert.rejects(generate(), invalidArchive);
});

for (const [compiler, override] of [
  ["tsc", "--rootDir src"],
  ["tspc", "--declarationDir dist/@mf-types/compiled-types/other"],
  ["tsc", "--noEmit"],
  ["tspc", "--listFilesOnly"],
]) {
  test(`SDK ZIP validation rejects retained output after switching to ${compiler} ${override}`, async (t) => {
    const { appDir, src, generate } = customBuildInfoProject(t, compiler + " @build.args", {
      ".": "./src/index.ts",
    });
    const args = path.join(appDir, "build.args");
    const entry = path.join(src, "index.ts");
    fs.writeFileSync(args, "--rootDir . --declarationDir dist/@mf-types/compiled-types");
    fs.writeFileSync(entry, "export default 1;");
    await generate();
    fs.writeFileSync(args, override);
    fs.writeFileSync(entry, "export default 2;");
    await assert.rejects(generate(), invalidArchive);
  });
}

function defaultBuildInfoProject(t: TestContext) {
  const { appDir, src, configFile } = sdkProject(t);
  fs.writeFileSync(
    path.join(appDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { types: [], rootDir: ".", target: "es2022", jsx: "preserve" },
      include: ["src"],
    }),
  );
  const generate = (compilerInstance: string) => {
    const generateTypes = {
      compilerInstance,
      compileInChildProcess: compilerInstance.startsWith("tspc"),
    };
    const mf = { name: "catalog", exposes: { ".": "./src/index.ts" }, dts: { generateTypes } };
    fs.writeFileSync(
      configFile,
      `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default { plugins: [pluginModuleFederation(${JSON.stringify(mf)})] };`,
    );
    return generateLocalFederatedTypes({
      appDir,
      configFile,
      name: mf.name,
      envMode: "development",
      workspaceFingerprint: "same",
      cacheBypass: "forced-rebuild",
    });
  };
  return { src, generate };
}

for (const [compiler, override] of [
  ["tsc", "--noEmit"],
  ["tspc", "--listFilesOnly"],
  ["tsc", "--rootDir src"],
  ["tspc", "--declarationDir dist/@mf-types/compiled-types/other"],
]) {
  test(`SDK ZIP validation rejects direct ${compiler} ${override} with default build info`, async (t) => {
    const { src, generate } = defaultBuildInfoProject(t);
    const entry = path.join(src, "index.ts");
    fs.writeFileSync(entry, "export default 1 as const;");
    await generate(compiler);
    fs.writeFileSync(entry, "export default 2 as const;");
    await assert.rejects(generate(`${compiler} ${override}`), invalidArchive);
  });
}

test("SDK ZIP validation checks direct --moduleSuffixes with default build info", async (t) => {
  const { src, generate } = defaultBuildInfoProject(t);
  const command = "tsc --moduleSuffixes .native,";
  fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './model.mdx';");
  fs.writeFileSync(path.join(src, "model.mdx.native.tsx"), "export default 1;");
  await generate(command);
  fs.writeFileSync(path.join(src, "model.mdx.ts"), "export default 2;");
  await assert.rejects(generate(command), invalidArchive);
});

test("SDK ZIP validation rejects an old entry after switching an expose to .mts", async (t) => {
  const { src, generate, setExposes } = customBuildInfoProject(t, "tsc", { ".": "./src/index.ts" });
  fs.writeFileSync(path.join(src, "index.ts"), "export default 'old';");
  fs.writeFileSync(path.join(src, "other.mts"), "export default 'new';");
  await generate();
  setExposes({ ".": "./src/other.mts" });
  await assert.rejects(generate(), invalidArchive);
});

for (const source of [
  "checkJs",
  "symlink",
  "shared",
  "shared with fallback",
  "empty CLI list",
] as const) {
  test(`SDK ZIP validation requires a CLI-only declaration for ${source}`, async (t) => {
    const shared = source.startsWith("shared");
    const { appDir, src, buildInfo, generate } = customBuildInfoProject(
      t,
      shared ? "tspc @build.args" : "tsc @build.args",
      { ".": "./src/index.ts" },
      { rootDir: shared ? ".." : "." },
    );
    const args =
      (source === "empty CLI list" ? "--types " : "") +
      "--moduleSuffixes .native," +
      (source === "checkJs" ? " --checkJs true" : "");
    fs.writeFileSync(path.join(appDir, "build.args"), args);
    const request = shared ? "../../shared/model.mdx" : "./model.mdx";
    fs.writeFileSync(path.join(src, "index.ts"), `export { default } from '${request}';`);
    const input = path.resolve(src, request + (source === "checkJs" ? ".native.js" : ".native.ts"));
    fs.mkdirSync(path.dirname(input), { recursive: true });
    if (source === "shared with fallback") {
      fs.writeFileSync(path.resolve(src, request + ".ts"), "export default 2;");
      // The plain shared input is valid until a higher-priority sibling appears.
      await generate();
    }
    if (source === "symlink") {
      fs.writeFileSync(path.join(src, "target.ts"), "export default 1;");
      fs.symlinkSync("target.ts", input);
    } else fs.writeFileSync(input, "export default 1;");

    await generate();
    const state = fs.readFileSync(buildInfo);
    const output = shared ? "shared" : "src";
    fs.unlinkSync(
      path.join(appDir, "dist/@mf-types/compiled-types", output, "model.mdx.native.d.ts"),
    );
    await assert.rejects(
      generate(),
      (error) =>
        error instanceof DiagnosticError &&
        error.details.reason === "archive-invalid" &&
        error.message.includes("model.mdx.native.d.ts"),
    );
    assert.deepEqual(fs.readFileSync(buildInfo), state);
  });
}

for (const limit of ["depth-limit", "size-limit"]) {
  test(`SDK ZIP validation reports ${limit} after the original compiler runs`, async (t) => {
    const depth = limit === "depth-limit";
    const { appDir, src, buildInfo, generate } = customBuildInfoProject(
      t,
      (depth ? "tsc" : "tspc") + " @build.args",
      { ".": "./src/index.ts" },
    );
    fs.writeFileSync(path.join(src, "index.ts"), "export { default } from './model.mdx';");
    fs.writeFileSync(path.join(src, "model.mdx.native.ts"), "export default 1;");
    const option = "--moduleSuffixes .native,";
    const args = path.join(appDir, "build.args");
    if (depth) {
      fs.writeFileSync(args, "@1.args");
      for (let i = 1; i < 16; i++) {
        fs.writeFileSync(path.join(appDir, i + ".args"), i === 15 ? option : `@${i + 1}.args`);
      }
    } else fs.writeFileSync(args, option.padStart(1024 * 1024));
    const result = await generate();
    assert.equal(result.inputsFingerprint, null);
    const state = fs.readFileSync(buildInfo);
    fs.unlinkSync(path.join(appDir, "dist/@mf-types/compiled-types/src/model.mdx.native.d.ts"));
    if (depth) {
      fs.writeFileSync(path.join(appDir, "15.args"), "@16.args");
      fs.writeFileSync(path.join(appDir, "16.args"), option);
    } else fs.appendFileSync(args, " ");
    await assert.rejects(
      generate(),
      (error) =>
        error instanceof DiagnosticError &&
        error.details.reason === "archive-invalid" &&
        error.message.includes(limit) &&
        !error.message.includes(option),
    );
    assert.deepEqual(fs.readFileSync(buildInfo), state);
  });
}

// Pass a second workspace with TS 5.9.2 to exercise the CLI-only toolchain as well.
for (const scenario of [
  { name: "switching the ZIP cache", serial: false, cliOnly: false, options: "" },
  {
    name: "switching the ZIP cache in an exclusive slot",
    serial: false,
    cliOnly: false,
    exclusiveSlot: true as const,
    options: "",
  },
  {
    name: "serial to parallel to serial with caching off",
    serial: true,
    cliOnly: true,
    options: "",
  },
  {
    name: "restoring extra tspc arguments",
    serial: true,
    cliOnly: false,
    options: 'compilerInstance: "tspc --skipLibCheck true"',
  },
  {
    name: "restoring an afterGenerate hook",
    serial: true,
    cliOnly: false,
    options: 'compilerInstance: "tspc", afterGenerate: async () => {}',
  },
  {
    name: "returning to tsc with extra arguments",
    serial: true,
    cliOnly: false,
    options: 'compilerInstance: "tsc --skipLibCheck true"',
  },
  {
    name: "returning to tsc with afterGenerate",
    serial: true,
    cliOnly: false,
    options: 'compilerInstance: "tsc", afterGenerate: async () => {}',
  },
  {
    name: "returning to the standalone SDK with the same tspc config",
    serial: true,
    cliOnly: false,
    standalone: true,
    options: "",
  },
  ...(["tsc", "tspc"] as const).map((trailingContextCompiler) => ({
    name: `returning to the standalone SDK with a trailing slash in the ${trailingContextCompiler} context`,
    serial: true,
    cliOnly: false,
    standalone: true,
    options: "",
    trailingContextCompiler,
    exclusiveSlot: undefined,
  })),
  ...(["tsc", "tspc"] as const).flatMap((customCompiler) =>
    [false, true].map((responseFile) => ({
      name: `returning to the standalone SDK with a custom ${customCompiler} tsBuildInfoFile in ${responseFile ? "@build.args" : "tsconfig.json"}`,
      serial: true,
      cliOnly: false,
      standalone: true,
      options: "",
      customCompiler,
      responseFile,
      exclusiveSlot: customCompiler === "tspc" ? (true as const) : undefined,
    })),
  ),
]) {
  test(scenario.name + " cannot replay stale retained declarations", async (t) => {
    const toolchain = (scenario.cliOnly && process.argv[3]) || process.argv[2];
    const { appDir, src, configFile } = sdkProject(t, toolchain);
    const entry = path.join(src, "index.ts");
    const customCompiler = "customCompiler" in scenario && scenario.customCompiler;
    const trailingContextCompiler =
      "trailingContextCompiler" in scenario && scenario.trailingContextCompiler;
    const responseFile = "responseFile" in scenario && scenario.responseFile;
    const buildInfo = path.join(
      appDir,
      customCompiler ? "custom.tsbuildinfo" : "node_modules/.cache/mf-types/.tsbuildinfo",
    );
    const argsFile = path.join(appDir, "build.args");
    if (responseFile) fs.writeFileSync(argsFile, `--tsBuildInfoFile "${buildInfo}"`);
    const compilerInstance = responseFile
      ? `${customCompiler} "@${argsFile}"`
      : customCompiler || trailingContextCompiler || "tspc";
    const contextOption = trailingContextCompiler
      ? `context: ${JSON.stringify(appDir + "/")},`
      : "";
    fs.writeFileSync(
      path.join(appDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          types: [],
          rootDir: ".",
          ...(customCompiler && !responseFile && { tsBuildInfoFile: buildInfo }),
        },
        include: ["src"],
      }),
    );
    for (const revision of ["one", "two", "one"]) {
      const serial = scenario.serial && revision === "one";
      const cacheBypass =
        revision === "two" && !scenario.cliOnly ? "forced-rebuild" : "cache-disabled";
      const options =
        serial && scenario.options
          ? scenario.options
          : `compilerInstance: ${JSON.stringify(compilerInstance)}`;
      fs.writeFileSync(
        configFile,
        `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { ".": "./src/index.ts" },
  dts: { generateTypes: { ${contextOption} ${options} } }
})] };`,
      );
      const expected = `export type Revision = "${revision}";`;
      fs.writeFileSync(entry, expected);
      const input = { appDir, configFile, name: "catalog", envMode: "development" };
      let zipPath: string;
      if (serial && scenario.standalone) {
        const sdk = await prepareGeneration(input);
        if (trailingContextCompiler) assert.equal(sdk.remote?.context, appDir + "/");
        await sdk
          .mfRequire("@module-federation/dts-plugin/core")
          .generateTypes({ remote: sdk.remote });
        zipPath = sdk.zipPath;
        assert.ok(fs.statSync(buildInfo).size > 0);
      } else if (customCompiler) {
        const request = {
          ...input,
          workspaceFingerprint: revision,
          parallel: !!scenario.exclusiveSlot,
          exclusiveSlot: scenario.exclusiveSlot,
          experimentalTspcApi: true,
        };
        const previous = fs.readFileSync(buildInfo);
        for (const bypass of ["forced-rebuild", undefined] as const) {
          const archive = await generateLocalFederatedTypes({ ...request, cacheBypass: bypass });
          assert.equal(
            archive.cacheReason,
            bypass ?? (responseFile ? "compiler-response-file" : "custom-build-info"),
          );
          assert.equal(archive.current, false);
          assert.equal(archive.inputsFingerprint, null);
          assert.notDeepEqual(fs.readFileSync(buildInfo), previous);
          zipPath = archive.zipPath;
        }
      } else {
        const archive = await generateLocalFederatedTypes({
          ...input,
          workspaceFingerprint: revision,
          parallel: !serial && trailingContextCompiler !== "tsc",
          exclusiveSlot: scenario.exclusiveSlot,
          experimentalTspcApi: !scenario.cliOnly,
          cacheBypass,
        });
        assert.equal(archive.cacheReason, cacheBypass);
        if (serial) assert.equal(fs.existsSync(buildInfo), false);
        if (cacheBypass === "forced-rebuild") {
          assert.ok(archive.inputsFingerprint);
          if (trailingContextCompiler !== "tsc")
            assert.match(archive.inputsFingerprint, /^tspc-v2:/);
        }
        if (scenario.standalone) assert.equal(fs.statSync(buildInfo).size, 0);
        if (!scenario.serial && revision === "two") {
          // A cache hit must not invalidate state written by another build.
          const state = JSON.stringify({ fileNames: ["index.ts"], version: "5.9.3" });
          fs.mkdirSync(path.dirname(buildInfo), { recursive: true });
          fs.writeFileSync(buildInfo, state);
          assert.ok(archive.inputsFingerprint);
          const repeat = {
            ...input,
            workspaceFingerprint: revision,
            parallel: true,
            exclusiveSlot: scenario.exclusiveSlot,
            experimentalTspcApi: true,
            confirmed: { ...archive, inputsFingerprint: archive.inputsFingerprint },
          };
          const hit = await generateLocalFederatedTypes(repeat);
          assert.equal(hit.cacheReason, "cache-hit");
          assert.equal(hit.current, true);
          assert.equal(hit.zipHash, archive.zipHash);
          assert.equal(fs.readFileSync(buildInfo, "utf8"), state);
          if (scenario.exclusiveSlot) {
            fs.appendFileSync(archive.zipPath, "changed");
            const rebuilt = await generateLocalFederatedTypes(repeat);
            assert.equal(rebuilt.cacheReason, "zip-changed");
            assert.equal(rebuilt.current, false);
            assert.ok(rebuilt.inputsFingerprint);
          }
        }
        zipPath = archive.zipPath;
      }
      const declaration = await verifyArchiveBytes(
        fs.readFileSync(zipPath!),
        appDir,
        async (_, files) =>
          files.find(
            ({ name }) => name.startsWith("compiled-types/") && name.endsWith("/index.d.ts"),
          ),
      );
      assert.ok(declaration);
      assert.equal(Buffer.from(declaration.bytes).toString().trim(), expected);
      assert.equal(
        fs.readFileSync(path.join(appDir, "dist/@mf-types", declaration.name), "utf8").trim(),
        expected,
      );
      if (customCompiler && revision === "two") {
        // The SDK keeps the public re-export but incremental tsc skips the missing target.
        // A forced build must not report that ZIP as ready or discard user-owned state.
        const state = fs.readFileSync(buildInfo);
        fs.unlinkSync(path.join(appDir, "dist/@mf-types", declaration.name));
        await assert.rejects(
          generateLocalFederatedTypes({
            ...input,
            workspaceFingerprint: revision,
            cacheBypass: "forced-rebuild",
            buildArchiveIndex: true,
          }),
          /missing declaration .*compiled-types\/src\/index\.d\.ts/i,
        );
        assert.deepEqual(fs.readFileSync(buildInfo), state);
      }
    }
  });
}

test("Compiler API and tspc agree on a fresh graph after a transitive import changes", (t) => {
  const toolchain = process.argv[2];
  assert.ok(toolchain, "Pass the tspc A/B toolchain workspace as the first argument");
  const fromToolchain = createRequire(path.resolve(toolchain, "package.json"));
  const tspc = fromToolchain.resolve("ts-patch/bin/tspc.js");
  const fromCompiler = createRequire(tspc);
  const library = fromCompiler.resolve("typescript");
  const ts = fromCompiler(library);
  assert.equal(ts.version, "5.9.3");
  assert.equal(fromToolchain("ts-patch/package.json").version, "3.3.0");

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mf-tspc-graph-")));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const src = path.join(root, "src");
  const config = path.join(root, "tsconfig.json");
  const entry = path.join(src, "index.ts");
  const bridge = path.join(src, "bridge.ts");
  const outside = path.join(root, "shared.ts");
  fs.mkdirSync(src);
  fs.writeFileSync(entry, 'export type { Nested } from "./bridge";\n');
  fs.writeFileSync(bridge, "export type Nested = string;\n");
  fs.writeFileSync(outside, "export type Outside = number;\n");
  fs.writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: {
        rootDir: "./src",
        declaration: true,
        emitDeclarationOnly: true,
        incremental: true,
        types: [],
      },
      files: ["src/index.ts"],
    }),
  );
  const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic() {
      assert.fail("Cannot parse the graph fixture");
    },
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.errors, []);
  const options = JSON.stringify(parsed.options);

  function readGraph(args: string[]) {
    return execFileSync(process.execPath, args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TSP_CACHE_DIR: path.join(root, "ts-patch-cache") },
      timeout: 60_000,
    })
      .trimEnd()
      .split(/\r?\n/)
      .sort();
  }
  const readApi = () => readGraph(["-e", compilerProgramProbe, library, config, options]);
  const readCli = () =>
    readGraph([
      tspc,
      "--project",
      config,
      "--listFilesOnly",
      "--generateTrace",
      "null",
      "--pretty",
      "false",
    ]);

  const before = readApi();
  assert.deepEqual(before, readCli());
  assert.ok(before.includes(entry) && before.includes(bridge));
  assert.ok(!before.includes(outside));

  fs.writeFileSync(bridge, 'export type { Outside as Nested } from "../shared";\n');
  const after = readApi();
  assert.deepEqual(after, readCli());
  assert.deepEqual(after, [...before, outside].sort());
});

function retainedTspcProject(t: TestContext, options: Record<string, unknown> = {}) {
  const { appDir, src, configFile } = sdkProject(t);
  fs.writeFileSync(
    configFile,
    `
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default { plugins: [pluginModuleFederation({
  name: "catalog", exposes: { ".": "./src/index.ts" },
  dts: { generateTypes: { compilerInstance: "tspc" } }
})] };`,
  );
  fs.writeFileSync(
    path.join(appDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { types: [], rootDir: ".", ...options },
      include: ["src"],
    }),
  );
  const input = {
    appDir,
    configFile,
    name: "catalog",
    envMode: "development",
    workspaceFingerprint: "same",
    parallel: true,
    exclusiveSlot: true as const,
    experimentalTspcApi: true,
  };
  const repeat = async (confirmed: NonNullable<LocalGenerationInput["confirmed"]>) => {
    const events: LogFields[] = [];
    const result = await generateLocalFederatedTypes(
      { ...input, confirmed },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        ...noLog,
        event(level, event, fields) {
          const data = typeof fields === "function" ? fields() : fields;
          if (level === "debug" && data) events.push({ event, ...data });
        },
      },
    );
    return { result, events };
  };
  return { appDir, src, input, repeat };
}

test("a nested transformer manifest skips both Compiler API probes and uses the SDK CLI", async (t) => {
  const name = "typescript-transform-paths";
  const { appDir, src, input, repeat } = retainedTspcProject(t, {
    baseUrl: ".",
    paths: { "@/*": ["src/*"] },
    plugins: [{ transform: name, afterDeclarations: true }],
  });
  // Only modify the fixture's private transformer, never the linked toolchain.
  const local = path.join(appDir, "node_modules", name);
  fs.cpSync(path.resolve(process.argv[2], "node_modules", name), local, {
    recursive: true,
    dereference: true,
  });
  fs.writeFileSync(
    path.join(src, "index.ts"),
    '/** @no-transform-path */\nexport type { Value } from "@/value";',
  );
  fs.writeFileSync(path.join(src, "value.ts"), "export type Value = string;");
  const archive = await generateLocalFederatedTypes(input);
  assert.ok(archive.inputsFingerprint);
  const declaration = path.join(archive.zipPath.slice(0, -4), "compiled-types/src/index.d.ts");
  assert.match(fs.readFileSync(declaration, "utf8"), /from "\.\/value"/);
  fs.writeFileSync(
    path.join(local, "dist", "package.json"),
    JSON.stringify({ tsp: { tscOptions: { parseAllJsDoc: true } } }),
    { flag: "wx" },
  );
  const { result, events } = await repeat({
    ...archive,
    inputsFingerprint: archive.inputsFingerprint,
  });
  assert.ok(
    events.some(
      (e) => e.event === "types.rebuild.tspc-api" && e.decision === "transformer-nested-manifest",
    ),
  );
  assert.ok(events.some((e) => e.step === "--listFilesOnly" && e.succeeded));
  assert.ok(
    !events.some(
      (e) =>
        e.step === "tspc-files-api" ||
        e.step === "tspc-zip-check-emit" ||
        e.step === "tspc-zip-inputs",
    ),
  );
  assert.equal(result.current, false);
  assert.equal(result.inputsFingerprint, null);
  assert.equal(result.cacheReason, "compiler-unverified");
  assert.match(fs.readFileSync(declaration, "utf8"), /from "@\/value"/);
});

test("retained tspc ZIPs with transitive JSON imports verify declarations and track JSON changes", async (t) => {
  const { src, input, repeat } = retainedTspcProject(t, {
    module: "ESNext",
    moduleResolution: "bundler",
    resolveJsonModule: true,
    declarationMap: true,
    baseUrl: ".",
    paths: { "@/*": ["src/*"] },
    plugins: [{ transform: "typescript-transform-paths", afterDeclarations: true }],
  });
  const json = path.join(src, "data.json");
  fs.writeFileSync(json, '{"value":1}');
  fs.writeFileSync(
    path.join(src, "model.ts"),
    'import data from "./data.json"; export const value = data.value;',
  );
  fs.writeFileSync(path.join(src, "index.ts"), 'export { value } from "@/model";');
  const first = await generateLocalFederatedTypes(input);
  assert.ok(first.inputsFingerprint);
  const confirmed = { ...first, inputsFingerprint: first.inputsFingerprint };
  const declaration = path.join(first.zipPath.slice(0, -4), "compiled-types/src/model.d.ts");
  assert.match(fs.readFileSync(declaration, "utf8"), /value: number/);
  assert.ok(fs.statSync(declaration + ".map").isFile());
  const { result, events } = await repeat(confirmed);
  assert.equal(result.cacheReason, "cache-hit");
  assert.equal(result.current, true);
  assert.equal(result.zipHash, first.zipHash);
  assert.ok(events.some((e) => e.step === "tspc-zip-check-emit" && e.succeeded));
  assert.ok(!events.some((e) => e.step === "tspc-zip-fallback-preflight"));
  const cli = await generateLocalFederatedTypes({
    ...input,
    confirmed,
    experimentalTspcApi: false,
  });
  assert.equal(cli.cacheReason, "cache-hit");
  assert.equal(cli.zipHash, first.zipHash);

  fs.writeFileSync(json, '{"value":"updated"}');
  const changed = await repeat(confirmed);
  assert.equal(changed.result.cacheReason, "inputs-changed");
  assert.equal(changed.result.current, false);
  assert.match(fs.readFileSync(declaration, "utf8"), /value: string/);
});

test("a failed retained emit reports only safe Debug fields and rebuilds through the SDK", async (t) => {
  const { appDir, src, input, repeat } = retainedTspcProject(t, {
    module: "ESNext",
    moduleResolution: "bundler",
    resolveJsonModule: true,
  });
  fs.writeFileSync(path.join(src, "data.json"), '{"value":"private"}');
  fs.writeFileSync(
    path.join(src, "index.ts"),
    'import data from "./data.json"; export const value = data.value;',
  );
  const archive = await generateLocalFederatedTypes(input);
  assert.ok(archive.inputsFingerprint);
  const tree = archive.zipPath.slice(0, -4);
  const declaration = path.join(tree, "compiled-types/src/index.d.ts");
  const original = fs.readFileSync(declaration);
  // Model a previously confirmed, but stale, retained output. Both hash checks
  // must pass so that only the fresh compiler emit can detect the mismatch.
  fs.writeFileSync(declaration, "export type PrivateValue = number;");
  const fingerprint = await tspcOutputFingerprint(appDir, [tree], tree + ".d.ts");
  const confirmed = {
    ...archive,
    inputsFingerprint: archive.inputsFingerprint.replace(/:[a-f0-9]{64}$/, ":" + fingerprint),
  };
  const { result: rebuilt, events: debug } = await repeat(confirmed);
  const events = debug.filter(
    (e) => e.event === "types.rebuild.input-timing" && e.step === "tspc-zip-check-emit",
  );
  assert.equal(rebuilt.cacheReason, "compiler-unverified");
  assert.equal(rebuilt.cacheDetail, "tspc-zip-check-emit");
  assert.equal(rebuilt.current, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].succeeded, false);
  assert.equal(events[0].reason, "declaration-content-mismatch");
  assert.equal(events[0].checkedFiles, 0);
  assert.match(String(events[0].fileId), /^[a-f0-9]{12}$/);
  assert.doesNotMatch(JSON.stringify(events), /PrivateValue|index\.d\.ts|stdout|stderr/);
  assert.deepEqual(fs.readFileSync(declaration), original);
});

test("the retained ZIP proof checks the actual patched declaration emit", (t) => {
  const toolchain = process.argv[2];
  assert.ok(toolchain, "Pass the tspc A/B toolchain workspace as the first argument");
  const fromToolchain = createRequire(path.resolve(toolchain, "package.json"));
  const tspc = fromToolchain.resolve("ts-patch/bin/tspc.js");
  const patchedLibrary = fromToolchain.resolve("ts-patch/compiler/typescript.js");
  const ts = fromToolchain("typescript");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mf-tspc-zip-proof-")));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.symlinkSync(
    fs.realpathSync.native(path.resolve(toolchain, "node_modules")),
    path.join(root, "node_modules"),
    "dir",
  );
  const config = path.join(root, "tsconfig.json");
  const graph = path.join(root, "proof.json");
  const outDir = path.join(root, "out");
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "override"));
  // ParseAll exposes this directive to the transformer, unlike the supported tspc CLI.
  fs.writeFileSync(
    path.join(root, "src", "index.ts"),
    '/** @no-transform-path */\nexport type { Value } from "@/value";',
  );
  fs.writeFileSync(path.join(root, "src", "value.ts"), "export type Value = string;");
  fs.writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: {
        types: [],
        rootDir: ".",
        outDir,
        baseUrl: ".",
        declaration: true,
        emitDeclarationOnly: true,
        paths: { "@/*": ["override/*", "src/*"] },
        plugins: [{ transform: "typescript-transform-paths", afterDeclarations: true }],
      },
      files: ["src/index.ts"],
    }),
  );
  const env = { ...process.env, TSP_CACHE_DIR: path.join(root, "ts-patch-cache") };
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, args, {
      cwd: root,
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
  function recordGraph() {
    const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic() {
        assert.fail("Invalid fixture");
      },
    });
    assert.ok(parsed && !parsed.errors.length);
    const files = cli(tspc, "--listFilesOnly", "--project", config).trimEnd().split(/\r?\n/).sort();
    fs.writeFileSync(
      graph,
      JSON.stringify({ files, options: { ...parsed.options, configFilePath: undefined } }),
    );
  }
  const generate = () => cli(tspc, "--project", config);
  const verify = () =>
    cli(
      "-e",
      verifyTspcDeclarations,
      patchedLibrary,
      config,
      path.join(root, "probe.tsbuildinfo"),
      JSON.stringify([outDir]),
      graph,
    );
  generate();
  recordGraph();
  const declaration = path.join(outDir, "src", "index.d.ts");
  const old = fs.readFileSync(declaration);
  assert.match(old.toString(), /from "\.\/value"/);
  const before = fs.statSync(declaration, { bigint: true });
  assert.equal(verify(), "verified declarations\n");
  assert.equal(fs.statSync(declaration, { bigint: true }).ctimeNs, before.ctimeNs);
  fs.writeFileSync(path.join(root, "override", "value.ts"), "export type Value = number;");
  recordGraph();
  const rejected = (reason: string, extra = {}) => {
    assert.throws(verify, (error: unknown) => {
      assert.ok(error instanceof Error && "status" in error);
      const failure = tspcZipEmitFailure({ ...error, code: error.status });
      assert.equal(failure.reason, reason);
      assert.deepEqual(failure, { ...failure, ...extra });
      return true;
    });
  };
  rejected("declaration-stat", { ioCode: "ENOENT" });
  assert.deepEqual(fs.readFileSync(declaration), old);
  generate();
  recordGraph();
  assert.equal(verify(), "verified declarations\n");
  assert.notDeepEqual(fs.readFileSync(declaration), old);
  fs.writeFileSync(path.join(root, "override", "value.ts"), "export type Value = Missing;");
  rejected("pre-emit-diagnostic", { diagnosticCode: 2304 });
  fs.writeFileSync(
    graph,
    JSON.stringify({ ...JSON.parse(fs.readFileSync(graph, "utf8")), files: [] }),
  );
  rejected("graph-mismatch");
});
