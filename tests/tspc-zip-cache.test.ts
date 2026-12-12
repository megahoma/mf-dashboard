import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { tspcZipEmitFailure } from "../src/features/rebuild-types/lib/compiler-inputs.ts";
import type { LocalGenerationInput } from "../src/features/rebuild-types/models/generate.ts";
import {
  TSPC_ZIP_EMIT_EXIT,
  isZipEmitFailure,
} from "../src/features/rebuild-types/models/tspc-zip-emit.ts";
import {
  reuseTspcZip,
  tspcOutputFingerprint,
  verifyTspcDeclarations,
} from "../src/features/rebuild-types/lib/tspc-zip-cache.ts";
import { sha256 } from "../src/shared/lib/fingerprint.ts";
import { zipFixture } from "./support/zip.ts";

test("ZIP emit Debug distinguishes child failures without exposing the command or output", () => {
  const secret = { stdout: "private source", stderr: "private path", cmd: "private args" };
  for (const [failure, expected] of [
    [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, { reason: "output-limit" }],
    [{ killed: true, signal: "SIGTERM" }, { reason: "timeout" }],
    [{ code: 1 }, { reason: "exit-code", exitCode: 1 }],
    [{ signal: "SIGKILL" }, { reason: "signal", signal: "SIGKILL" }],
    [{ signal: "private" }, { reason: "signal" }],
    [{ code: "EEXIST" }, { reason: "setup", ioCode: "EEXIST" }],
    [{ code: "private message" }, { reason: "setup" }],
  ]) {
    assert.deepEqual(tspcZipEmitFailure({ ...secret, ...failure }), expected);
  }
});

test("ZIP emit Debug cannot attribute a reserved exit code to the probe without its reply", async () => {
  const code = TSPC_ZIP_EMIT_EXIT["declaration-content-mismatch"];
  await assert.rejects(
    promisify(execFile)(process.execPath, ["-e", `process.exit(${code})`]),
    (error) => {
      assert.deepEqual(tspcZipEmitFailure(error), { reason: "exit-code", exitCode: code });
      return true;
    },
  );
});

test("ZIP emit Debug only accepts known checks and bounded diagnostic metadata", () => {
  const reason = "pre-emit-diagnostic";
  const code = TSPC_ZIP_EMIT_EXIT[reason];
  const expected = { reason, exitCode: code };
  const unknown = { reason: "exit-code", exitCode: code };
  const metadata = { reason, diagnosticCode: 2304, checkedFiles: 0, fileId: "123456789abc" };
  const parse = (data: unknown) =>
    tspcZipEmitFailure({ code, stdout: "plugin output\nzip-emit " + JSON.stringify(data) + "\n" });
  assert.deepEqual(parse(metadata), { ...expected, ...metadata });
  for (const invalid of [
    { fileId: "private.ts" },
    { ioCode: "private" },
    { stdout: "private" },
    { checkedFiles: "private" },
    { checkedFiles: -1 },
    { diagnosticCode: 2.5 },
    { stderr: "private" },
  ]) {
    assert.deepEqual(parse({ ...metadata, ...invalid }), unknown);
    assert.equal(isZipEmitFailure({ ...expected, ...invalid }), false);
  }
  assert.equal(isZipEmitFailure({ reason: "private" }), false);
  assert.deepEqual(parse({ reason }), unknown);
  assert.deepEqual(parse({ ...metadata, reason: "graph-mismatch" }), unknown);
  assert.deepEqual(parse({ ...metadata, exitCode: code }), unknown);
  assert.deepEqual(parse({ ...metadata, signal: "SIGTERM" }), unknown);
  assert.deepEqual(tspcZipEmitFailure({ code, stdout: "zip-emit {broken}\n" }), unknown);
});

test("a skipped emit needs a planned JSON omission and every other output exactly once", async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mf-emit-plan-")));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const compiler = path.join(root, "compiler.cjs");
  const graph = path.join(root, "graph.json");
  const buildInfo = path.join(root, "private.tsbuildinfo");
  const outputs = ["index.d.ts", "index.d.ts.map", "model.d.ts", "model.d.ts.map"];
  for (const file of outputs) fs.writeFileSync(path.join(root, file), file);
  fs.writeFileSync(
    graph,
    JSON.stringify({
      files: ["data.json", "index.ts", "model.ts"],
      options: { emitDeclarationOnly: true, declarationMap: true, incremental: true },
    }),
  );
  // Simulate missing writes even though the retained files are all present.
  fs.writeFileSync(
    compiler,
    `
const { files, options } = require("./graph.json");
const sources = files.map(fileName => ({ fileName }));
const { plannedJson, writes } = JSON.parse(process.argv[2]);
module.exports = {
  version: "5.9.3", sys: {}, JSDocParsingMode: {},
  getParsedCommandLineOfConfigFile: () => ({ options, fileNames: files, errors: [] }),
  createCompilerHost: () => ({}),
  getPreEmitDiagnostics: () => [],
  isJsonSourceFile: source => source === sources[0],
  forEachEmittedFile(program, visit) {
    if (plannedJson) visit({}, sources[0]);
    for (const source of sources.slice(1)) {
      const declarationFilePath = source.fileName.replace(".ts", ".d.ts");
      visit({ declarationFilePath, declarationMapPath: declarationFilePath + ".map" }, source);
    }
    visit({ buildInfoPath: program.options.tsBuildInfoFile });
  },
  createProgram: ({ options }) => ({
    options,
    getSourceFiles: () => sources,
    emit(_, write) {
      for (const file of writes) write(file, file);
      return { emitSkipped: true, diagnostics: [] };
    },
  }),
};`,
  );
  const verify = async (writes: string[], plannedJson = true) => {
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "-e",
          verifyTspcDeclarations,
          compiler,
          JSON.stringify({ plannedJson, writes }),
          buildInfo,
          JSON.stringify([root]),
          graph,
        ],
        { cwd: root },
      );
      return stdout;
    } catch (error) {
      return tspcZipEmitFailure(error).reason;
    }
  };
  const all = [...outputs, buildInfo];
  assert.equal(await verify(all), "verified declarations\n");
  assert.equal(await verify(all, false), "emit-skipped");
  for (const missing of all) {
    assert.equal(await verify(all.filter((file) => file !== missing)), "incomplete-emit");
  }
  assert.equal(await verify([...all, outputs[0]]), "unexpected-output");
  assert.equal(fs.existsSync(buildInfo), false);
});

for (const [change, reason] of [
  ["none", "cache-hit"],
  ["compiler inputs", "inputs-changed"],
  ["retained declaration", "retained-types-changed"],
  ["API", "retained-types-changed"],
  ["missing API", "retained-types-changed"],
  ["ZIP", "zip-changed"],
  ["graph changes during the emit probe", "compiler-unverified"],
  ["input read fails after the emit probe", "compiler-unverified"],
  ["recheck rejects the new graph", "compiler-unverified"],
  ["legacy cache format", "no-confirmation"],
  ["forced", "forced-rebuild"],
] as const) {
  test(`tspc ZIP reuse with ${change}`, async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "mf-tspc-zip-")));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const zipPath = path.join(root, "types.zip");
    const api = path.join(root, "api.d.ts");
    const retained = path.join(root, "retained");
    const declaration = path.join(retained, "index.d.ts");
    const text = "export type Value = string;";
    const zip = zipFixture([{ file: "index.d.ts", text }]);
    const input: LocalGenerationInput = {
      appDir: root,
      name: "catalog",
      configFile: path.join(root, "rsbuild.config.ts"),
      envMode: "development",
      workspaceFingerprint: "sources-and-dependencies",
    };
    let compilerInputs = "first";
    let graph = ["index.ts"];
    let checkedGraph: string[] | undefined;
    let generations = 0;
    let probes = 0;
    let checks = 0;
    const graphChanges =
      change === "graph changes during the emit probe" ||
      change === "recheck rejects the new graph";
    const rejectedGraph = new Error("Fresh graph and write paths could not be verified");
    const proofFor = (files: string[]) => ({
      inputs: async () => {
        if (change === "input read fails after the emit probe" && probes > 0 && checks === 1)
          throw new Error("Failed to re-read compiler inputs");
        return sha256(JSON.stringify([compilerInputs, files]));
      },
      outputs: () => tspcOutputFingerprint(root, [retained], api),
      verifyDeclarations: async () => {
        probes++;
        if (graphChanges) {
          graph = [...graph, "shared.ts"];
          throw new Error("Compiler graph changed");
        }
      },
    });
    const build = (options: LocalGenerationInput) => {
      checkedGraph = graph;
      return reuseTspcZip(
        options,
        zipPath,
        proofFor(graph),
        async () => {
          assert.deepEqual(checkedGraph, graph);
          generations++;
          fs.mkdirSync(retained, { recursive: true });
          fs.writeFileSync(declaration, text);
          fs.writeFileSync(api, text);
          fs.writeFileSync(zipPath, zip);
          return { zipPath, zipHash: sha256(zip) };
        },
        async () => {
          checks++;
          checkedGraph = graph;
          if (change === "recheck rejects the new graph" && graph.length > 1) throw rejectedGraph;
          return proofFor(checkedGraph);
        },
        (_phase, work) => work(),
        () => {},
      );
    };
    const first = await build(input);
    assert.equal(first.current, false);
    assert.match(first.inputsFingerprint ?? "", /^tspc-v2:[a-f0-9]{64}:[a-f0-9]{64}$/);
    const confirmed = {
      zipPath,
      zipHash: first.zipHash,
      inputsFingerprint:
        change === "legacy cache format" ? `tspc-v1:${sha256("old")}` : first.inputsFingerprint!,
    };
    if (change === "compiler inputs") compilerInputs = "second";
    if (change === "retained declaration") fs.writeFileSync(declaration, "export {};");
    if (change === "API") fs.writeFileSync(api, "export {};");
    if (change === "missing API") fs.unlinkSync(api);
    if (change === "ZIP") fs.appendFileSync(zipPath, "changed");
    const secondBuild = build({
      ...input,
      confirmed,
      ...(change === "forced" && { cacheBypass: "forced-rebuild" }),
    });
    if (change === "recheck rejects the new graph") {
      await assert.rejects(secondBuild, rejectedGraph);
      assert.equal(probes, 1);
      assert.equal(checks, 2);
      assert.equal(generations, 1);
      return;
    }
    const second = await secondBuild;
    assert.equal(second.current, change === "none");
    assert.equal(second.cacheReason, reason);
    const readFailed = change === "input read fails after the emit probe";
    assert.equal(
      second.cacheDetail,
      graphChanges ? "tspc-zip-check-emit" : readFailed ? "tspc-zip-inputs" : undefined,
    );
    if (graphChanges) assert.equal(second.inputsFingerprint, null);
    assert.equal(probes, change === "none" || graphChanges || readFailed ? 1 : 0);
    assert.equal(checks, change === "none" ? 1 : 2);
    assert.equal(generations, change === "none" ? 1 : 2);
    assert.equal(second.zipHash, first.zipHash);
    assert.equal(fs.readFileSync(declaration, "utf8"), text);
  });
}

for (const mode of [
  "cold",
  "legacy",
  "forced",
  "cold with a read failure",
  "forced with a read failure",
] as const) {
  test(`tspc rechecks the graph and write paths after hashing (${mode})`, async () => {
    const appDir = path.resolve("fixture");
    const zipPath = path.join(appDir, "types.zip");
    const zipHash = sha256("archive");
    const force = mode === "forced" || mode === "forced with a read failure";
    const failRead = mode.endsWith("with a read failure");
    const input: LocalGenerationInput = {
      appDir,
      configFile: path.join(appDir, "rsbuild.config.ts"),
      name: "catalog",
      envMode: "development",
      workspaceFingerprint: "sources-and-dependencies",
      ...(mode === "legacy" && {
        confirmed: { zipPath, zipHash, inputsFingerprint: `tspc-v1:${sha256("old")}` },
      }),
      ...(force && { cacheBypass: "forced-rebuild" }),
    };
    const steps: string[] = [];
    const initialGraph = ["index.ts"];
    let graph = initialGraph;
    let admittedGraph = initialGraph;
    const proof = {
      inputs: async () => {
        await Promise.resolve();
        graph = [...initialGraph, "dependency.ts"];
        steps.push("input read completed");
        if (failRead) throw new Error("Compiler input became unavailable");
        return sha256(JSON.stringify(initialGraph));
      },
      outputs: async () => {
        steps.push("read outputs");
        return sha256("outputs");
      },
      verifyDeclarations: async () => {
        steps.push("verify cached declarations");
      },
    };
    const archive = await reuseTspcZip(
      input,
      zipPath,
      proof,
      async () => {
        steps.push("SDK emit");
        assert.deepEqual(admittedGraph, graph);
        return { zipPath, zipHash };
      },
      async () => {
        steps.push("verify graph and write paths");
        admittedGraph = graph;
        return {
          ...proof,
          inputs: async () => {
            steps.push("read refreshed inputs");
            return sha256(JSON.stringify(admittedGraph));
          },
        };
      },
      (_phase, work) => work(),
      () => {},
    );
    assert.deepEqual(steps, [
      "input read completed",
      "verify graph and write paths",
      "SDK emit",
      ...(!failRead ? ["read refreshed inputs"] : []),
    ]);
    assert.equal(archive.current, false);
    assert.equal(
      archive.cacheReason,
      force ? "forced-rebuild" : failRead ? "compiler-unverified" : "no-confirmation",
    );
    assert.equal(archive.cacheDetail, failRead && !force ? "tspc-zip-inputs" : undefined);
    assert.equal(archive.inputsFingerprint, null);
  });
}

for (const [failure, prior, expectedReason] of [
  ["inputs", "cold", "compiler-unverified"],
  ["inputs", "forced", "forced-rebuild"],
  ["inputs", "moved ZIP", "zip-path-changed"],
  ["outputs", "cold", "no-confirmation"],
  ["config", "cold", "no-confirmation"],
] as const) {
  test(`tspc distinguishes failed ${failure} after SDK emit (${prior})`, async () => {
    const appDir = path.resolve("fixture");
    const zipPath = path.join(appDir, "types.zip");
    const zipHash = sha256("new ZIP");
    const inputs = sha256("inputs");
    const outputs = sha256("outputs");
    const input: LocalGenerationInput = {
      appDir,
      configFile: path.join(appDir, "rsbuild.config.ts"),
      name: "catalog",
      envMode: "development",
      workspaceFingerprint: "workspace",
      ...(prior === "forced" && { cacheBypass: "forced-rebuild" }),
      ...(prior === "moved ZIP" && {
        confirmed: {
          zipPath: path.join(appDir, "previous.zip"),
          zipHash: sha256("old ZIP"),
          inputsFingerprint: `tspc-v2:${inputs}:${outputs}`,
        },
      }),
    };
    const steps: string[] = [];
    const check = (phase: string) => {
      steps.push(phase);
      if (failure === phase) throw new Error(`Failed to verify ${phase}`);
    };
    const proof = {
      inputs: async () => inputs,
      outputs: async () => outputs,
      verifyDeclarations: async () => assert.fail("Unexpected cached declaration probe"),
    };
    const archive = await reuseTspcZip(
      input,
      zipPath,
      proof,
      async () => {
        steps.push("emit");
        return { zipPath, zipHash };
      },
      async () => {
        steps.push("recheck");
        return {
          ...proof,
          inputs: async () => {
            check("inputs");
            return inputs;
          },
          outputs: async () => {
            check("outputs");
            return outputs;
          },
        };
      },
      (_phase, work) => work(),
      () => check("config"),
    );
    const phases = ["recheck", "emit", "inputs", "outputs", "config"];
    assert.deepEqual(steps, phases.slice(0, phases.indexOf(failure) + 1));
    assert.equal(archive.zipHash, zipHash);
    assert.equal(archive.current, false);
    assert.equal(archive.inputsFingerprint, null);
    assert.equal(archive.cacheReason, expectedReason);
    assert.equal(
      archive.cacheDetail,
      expectedReason === "compiler-unverified" ? "tspc-zip-inputs" : undefined,
    );
  });
}
