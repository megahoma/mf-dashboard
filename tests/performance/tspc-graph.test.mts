import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { compilerProgramProbe } from "../../src/features/rebuild-types/lib/compiler-program-probe.ts";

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
