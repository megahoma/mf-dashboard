import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyArchiveBytes } from "../../src/entities/federated-types/lib/archive.ts";
import { compilerProgramProbe } from "../../src/features/rebuild-types/lib/compiler-program-probe.ts";
import { generateLocalFederatedTypes } from "../../src/features/rebuild-types/lib/generate.mts";
import { prepareGeneration } from "../../src/features/rebuild-types/lib/load-project.ts";
import { verifyTspcDeclarations } from "../../src/features/rebuild-types/lib/tspc-zip-cache.ts";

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
    assert.ok(toolchain, "Pass the tspc A/B toolchain workspace as the first argument");
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mf-tspc-toggle-")));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    fs.symlinkSync(
      fs.realpathSync.native(path.resolve(toolchain, "node_modules")),
      path.join(root, "node_modules"),
      "dir",
    );
    const appDir = path.join(root, "catalog");
    fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
    const configFile = path.join(appDir, "rsbuild.config.ts");
    const entry = path.join(appDir, "src/index.ts");
    const customCompiler = "customCompiler" in scenario && scenario.customCompiler;
    const trailingContextCompiler =
      "trailingContextCompiler" in scenario && scenario.trailingContextCompiler;
    const responseFile = "responseFile" in scenario && scenario.responseFile;
    const buildInfo = path.join(
      appDir,
      customCompiler ? "custom.tsbuildinfo" : "node_modules/.cache/mf-types/.tsbuildinfo",
    );
    fs.writeFileSync(path.join(appDir, "package.json"), '{"name":"catalog","private":true}');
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
  fs.writeFileSync(path.join(root, "src", "index.ts"), 'export type { Value } from "@/value";');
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
  const before = fs.statSync(declaration, { bigint: true });
  assert.equal(verify(), "verified declarations\n");
  assert.equal(fs.statSync(declaration, { bigint: true }).ctimeNs, before.ctimeNs);
  fs.writeFileSync(path.join(root, "override", "value.ts"), "export type Value = number;");
  recordGraph();
  assert.throws(verify, /Command failed/);
  assert.deepEqual(fs.readFileSync(declaration), old);
  generate();
  recordGraph();
  assert.equal(verify(), "verified declarations\n");
  assert.notDeepEqual(fs.readFileSync(declaration), old);
});
