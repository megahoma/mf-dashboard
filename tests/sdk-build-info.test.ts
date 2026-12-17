import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { invalidateSdkBuildInfo } from "../src/features/rebuild-types/lib/sdk-build-info.ts";

const state = JSON.stringify({ fileNames: ["index.ts"], version: "5.9.3" });

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mf-sdk-info-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "catalog");
  const folder = path.join(app, "node_modules/.cache/mf-types");
  fs.mkdirSync(folder, { recursive: true });
  return { app, folder, file: path.join(folder, ".tsbuildinfo"), other: path.join(root, "other") };
}

test("SDK invalidation only resets the standard incremental state", (t) => {
  const { app, file, other } = fixture(t);
  fs.writeFileSync(other, state);
  fs.writeFileSync(
    path.join(app, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { tsBuildInfoFile: other } }),
  );
  invalidateSdkBuildInfo(app);
  assert.equal(fs.existsSync(file), false);
  for (const data of [state, JSON.stringify({ program: JSON.parse(state) })]) {
    fs.writeFileSync(file, data);
    invalidateSdkBuildInfo(app);
    invalidateSdkBuildInfo(app);
    assert.equal(fs.statSync(file).size, 0);
  }
  fs.writeFileSync(file, "unrelated");
  invalidateSdkBuildInfo(app);
  assert.equal(fs.readFileSync(file, "utf8"), "unrelated");
  assert.equal(fs.readFileSync(other, "utf8"), state);
});

for (const kind of ["symlink", "hard link", "linked directory", "directory"]) {
  test(
    `SDK invalidation rejects a ${kind} without following it`,
    { skip: process.platform === "win32" && kind === "symlink" },
    (t) => {
      const { app, folder, file, other } = fixture(t);
      if (kind === "linked directory") {
        fs.renameSync(folder, other);
        fs.symlinkSync(other, folder, "junction");
        fs.writeFileSync(path.join(other, ".tsbuildinfo"), state);
      } else {
        fs.writeFileSync(other, state);
        if (kind === "hard link") fs.linkSync(other, file);
        else if (kind === "symlink") fs.symlinkSync(other, file);
        else fs.mkdirSync(file);
      }
      assert.throws(() => invalidateSdkBuildInfo(app), /Cannot safely invalidate/);
      assert.equal(
        fs.readFileSync(
          kind === "linked directory" ? path.join(other, ".tsbuildinfo") : other,
          "utf8",
        ),
        state,
      );
    },
  );
}

test("SDK invalidation refuses a replacement between lookup and open", (t) => {
  const { app, file, other } = fixture(t);
  fs.writeFileSync(file, state);
  const open = fs.openSync;
  const swap = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === file) {
      swap.mock.restore();
      fs.renameSync(file, other);
      fs.writeFileSync(file, state);
    }
    return open(...args);
  });
  assert.throws(() => invalidateSdkBuildInfo(app), /Cannot safely invalidate/);
  assert.equal(fs.readFileSync(file, "utf8"), state);
  assert.equal(fs.readFileSync(other, "utf8"), state);
});

test("SDK invalidation rejects a linked app root", (t) => {
  const { app, file, other } = fixture(t);
  fs.writeFileSync(file, state);
  fs.symlinkSync(app, other, "junction");
  assert.throws(() => invalidateSdkBuildInfo(other), /Cannot safely invalidate/);
  assert.equal(fs.readFileSync(file, "utf8"), state);
});
