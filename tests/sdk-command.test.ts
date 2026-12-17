import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { sdkDeclarationProject } from "../src/features/rebuild-types/lib/sdk-project.ts";

function fixture(t: TestContext, options = {}) {
  const cwd = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-command-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const project = path.join(cwd, "config/sdk.json");
  fs.mkdirSync(path.dirname(project));
  fs.writeFileSync(
    project,
    JSON.stringify({
      compilerOptions: {
        rootDir: "..",
        declaration: true,
        outDir: "../dist/types",
        declarationDir: "../dist/types",
        module: "ESNext",
        ...options,
      },
      files: ["../src/index.ts", "../ambient.d.ts"],
    }),
  );
  const read = (...args: string[]) => {
    const result = sdkDeclarationProject(project, args, cwd);
    assert.ok(result);
    return result;
  };
  return { cwd, read };
}

test("SDK output overrides use compiler cwd and last value across nested response files", (t) => {
  const { cwd, read } = fixture(t);
  fs.writeFileSync(path.join(cwd, "config/build.args"), '--rootDir src "@more args"');
  fs.writeFileSync(path.join(cwd, "more args"), '--declarationDir "private output" --rootDir .');
  const build = "@config/build.args";
  const redirected = read("--declarationDir", "dist/types", build);
  assert.equal(redirected.emitIssue, "declaration-dir");
  assert.equal(redirected.hasCliOverrides, false);
  assert.ok(!JSON.stringify(redirected).includes("private output"));
  const restored = read(build, "--declarationDir", "./dist/../dist/types/");
  assert.equal(restored.emitIssue, undefined);
  assert.equal(restored.hasCliOverrides, false);
  assert.equal(read(build, "--rootDir", "src").emitIssue, "root-dir");
  assert.equal(read("--rootDir", cwd, "--outDir", "elsewhere").emitIssue, undefined);
  assert.equal(read("--outFile", "bundle.js").emitIssue, "out-file");
  assert.equal(read("--outFile", "bundle.js", "--outFile", "null").emitIssue, undefined);
  const literalPath = read("--declarationDir", "@missing");
  assert.equal(literalPath.responseIssue, undefined);
  assert.equal(literalPath.emitIssue, "declaration-dir");
});

test("cleared output paths use TypeScript defaults instead of restoring the SDK option", (t) => {
  const { read } = fixture(t);
  const clear = ["--declarationDir", "null"];
  assert.equal(read(...clear).emitIssue, undefined);
  assert.equal(read("--outDir", "other", ...clear).emitIssue, "declaration-dir");
  assert.equal(read(...clear, "--outDir", "null").emitIssue, "declaration-dir");
  assert.equal(read("--rootDir", "null").emitIssue, "root-dir");
  const src = fixture(t, { rootDir: "../src" });
  assert.equal(src.read("--rootDir", "null").emitIssue, undefined);
  const composite = fixture(t, { rootDir: "../src", composite: true });
  assert.equal(composite.read("--rootDir", "null").emitIssue, "root-dir");
  const bundle = fixture(t, { outFile: "./bundle.js" });
  assert.equal(bundle.read(...clear).emitIssue, "out-file");
  assert.equal(bundle.read(...clear, "--outFile", "null").emitIssue, undefined);
});

test("successful CLI modes without declaration emit cannot certify old SDK output", (t) => {
  const { cwd, read } = fixture(t);
  for (const flag of [
    "--noEmit",
    "--listFilesOnly",
    "--showConfig",
    "-h",
    "-?",
    "-v",
    "--all",
    "--init",
  ]) {
    assert.equal(read(flag).emitIssue, "no-emit", flag);
    assert.equal(read(flag, "false").emitIssue, undefined, flag);
    assert.equal(read(flag, "true", flag, "null").emitIssue, undefined, flag);
  }
  fs.writeFileSync(path.join(cwd, "build.args"), "--noEmit false --listFilesOnly --help");
  const restore = ["@build.args", "-h", "false", "--listFilesOnly", "false"];
  assert.equal(read("--noEmit", ...restore).emitIssue, undefined);
  assert.equal(read(...restore, "--NOEMIT").emitIssue, "no-emit");
  assert.equal(
    read("--declaration", "false", "--emitDeclarationOnly", "false").emitIssue,
    "no-emit",
  );
  assert.equal(read("-d", "null").emitIssue, "no-emit");
  assert.equal(read("-d", "false", "--declaration").emitIssue, undefined);
  assert.equal(read("--listFiles", "--noEmitOnError", "--listEmittedFiles").emitIssue, undefined);
  assert.equal(read("--noEmit", "@missing").responseIssue, "read-failed");
  assert.equal(read("--noEmit", "@missing").emitIssue, undefined);
});

test("SDK derives defaults after CLI overrides and preserves explicit inherited options", (t) => {
  const { cwd } = fixture(t);
  const project = path.join(cwd, "config/sdk.json");
  fs.writeFileSync(
    project,
    JSON.stringify({
      extends: "../tsconfig.json",
      compilerOptions: { rootDir: ".." },
      files: ["../index.ts"],
    }),
  );
  fs.writeFileSync(path.join(cwd, "tsconfig.json"), '{"extends":"./base.json"}');
  const base = path.join(cwd, "base.json");
  const read = (...args: string[]) => sdkDeclarationProject(project, args, cwd)!;
  fs.writeFileSync(base, '{"compilerOptions":{"target":"ESNext","checkJs":true}}');
  assert.equal(read("-t", "es5").node10Resolution, true);
  assert.equal(read("--checkJs", "false").allowJs, false);
  fs.writeFileSync(base, '{"compilerOptions":{"module":"ESNext"}}');
  assert.equal(read("-m", "commonjs").node10Resolution, true);
  fs.writeFileSync(
    base,
    '{"compilerOptions":{"module":"ESNext","moduleResolution":"classic","allowJs":true}}',
  );
  assert.equal(read("--module", "commonjs").node10Resolution, false);
  assert.equal(read("--checkJs", "false").allowJs, true);
});

test("only changes to resolution options enable extra SDK input probes", (t) => {
  const { read } = fixture(t, { moduleSuffixes: [".ios", ""] });
  assert.equal(read("-m", "esnext", "--moduleSuffixes", ".ios,").hasCliOverrides, false);
  assert.equal(read("--noEmit", "false", "--rootDir", ".").hasCliOverrides, false);
  assert.equal(read("--noEmit", "false", "--moduleSuffixes", ".web,").hasCliOverrides, true);
});
