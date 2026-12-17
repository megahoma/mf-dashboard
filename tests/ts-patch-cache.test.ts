import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { prepareTsPatchCache } from "../src/features/rebuild-types/lib/ts-patch-cache.ts";

test("ts-patch snapshots are verified and copied into independent private caches", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "mf-test-tspc-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const snapshotRoot = path.join(root, "snapshots");
  await mkdir(snapshotRoot);
  const key = "a".repeat(64);
  const originalHash = "b".repeat(32);
  const identity = async () => ({ key, originalHash });
  const moduleName = "patched.tsc.js";
  const contents =
    "/// tsp-module:\n" +
    `/// ${JSON.stringify({ tsVersion: "5.9.3", tspVersion: "3.3.0", moduleName: "tsc.js", originalHash })}\n` +
    "/// :tsp-module\nmodule.exports = {};\n";
  const actions: unknown[] = [];
  function prepare(name: string, fingerprint = identity) {
    const directory = path.join(root, name);
    return {
      local: path.join(directory, originalHash, moduleName),
      cache: prepareTsPatchCache(
        { root: snapshotRoot, directory, report: ({ action }) => actions.push(action) },
        fingerprint,
      ),
    };
  }
  const initial = prepare("first");
  const cold = await initial.cache;
  assert.equal(cold?.hit, false);
  await mkdir(path.dirname(initial.local), { recursive: true });
  await writeFile(initial.local, contents);
  await cold?.save();

  const second = prepare("second");
  const third = prepare("third");
  const secondCache = await second.cache;
  const thirdCache = await third.cache;
  assert.ok(secondCache?.hit);
  assert.ok(thirdCache?.hit);
  const snapshot = path.join(snapshotRoot, key, moduleName);
  const files = await Promise.all(
    [initial.local, second.local, third.local, snapshot].map((file) => stat(file)),
  );
  assert.equal(new Set(files.map(({ ino }) => ino)).size, files.length);
  await writeFile(second.local, "private change");
  assert.equal(await readFile(third.local, "utf8"), contents);
  assert.equal(await readFile(snapshot, "utf8"), contents);

  const changed = prepare("different-toolchain", async () => ({
    key: "c".repeat(64),
    originalHash,
  }));
  assert.equal((await changed.cache)?.hit, false);
  await assert.rejects(readFile(changed.local), { code: "ENOENT" });

  await writeFile(snapshot, contents + "// corrupted\n");
  const damaged = prepare("damaged");
  assert.equal((await damaged.cache)?.hit, false);
  await assert.rejects(readFile(damaged.local), { code: "ENOENT" });
  assert.deepEqual(actions, ["miss", "stored", "hit", "hit", "miss", "fallback"]);

  await writeFile(snapshot, contents);
  await Promise.all([secondCache.reject(), thirdCache.reject()]);
  const later = prepare("after-rejection");
  assert.equal(await later.cache, undefined);
  await assert.rejects(readFile(later.local), { code: "ENOENT" });
  assert.equal(await readFile(snapshot, "utf8"), contents);
  assert.equal(await readFile(third.local, "utf8"), contents);
  const otherKey = prepare("after-rejection-other-key", async () => ({
    key: "c".repeat(64),
    originalHash,
  }));
  assert.equal((await otherKey.cache)?.hit, false);
  assert.deepEqual(actions.slice(6), ["rejected", "skipped", "miss"]);
});
