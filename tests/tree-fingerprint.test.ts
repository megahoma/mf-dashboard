import assert from "node:assert/strict";
import { Hash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readInstalledEvidenceAsync,
  readInstalledEvidenceForRetryAsync,
} from "../src/entities/federated-types/lib/evidence-worker-client.mts";
import { readCheckedInstalledEvidence } from "../src/entities/federated-types/lib/observe.ts";
import {
  checkedTreeFingerprint,
  treeFingerprint,
} from "../src/entities/federated-types/lib/tree-fingerprint.ts";
import { readTree } from "../src/entities/federated-types/lib/types-tree.ts";
import { filesFingerprint } from "../src/shared/lib/fingerprint.ts";
import { createLogger } from "../src/shared/lib/logging.ts";
import { noLog } from "../src/shared/config/logging.ts";

function typesDir(t: test.TestContext): { root: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tree-fingerprint-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "index.d.ts");
  fs.writeFileSync(file, "export declare const value = 1;\n");
  const seconds = Math.floor(fs.statSync(file).mtimeMs / 1000);
  fs.utimesSync(file, seconds, seconds);
  return { root, file };
}

function useNameOrderedDirectories(t: test.TestContext) {
  const readdir = fs.readdirSync;
  return t.mock.method(fs, "readdirSync", (dir: string) => readdir(dir).sort());
}

function trackAsyncFiles(
  t: test.TestContext,
  onOpen?: (handle: fs.promises.FileHandle, index: number) => void | Promise<void>,
) {
  const open = fs.promises.open;
  const counts = { opened: 0, live: 0, peak: 0 };
  const mocked = t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
    const index = counts.opened++;
    const handle = await open(...args);
    counts.peak = Math.max(counts.peak, ++counts.live);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      counts.live--;
    };
    await onOpen?.(handle, index);
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return counts;
}

test("unchanged file stamps skip byte reads, including directory mtime changes", (t) => {
  const { root, file } = typesDir(t);
  const first = treeFingerprint(root);
  assert.equal(first, filesFingerprint(readTree(root)));
  const stat = fs.statSync(file);
  fs.utimesSync(root, stat.atime, new Date(stat.mtimeMs + 5000));
  const read = t.mock.method(fs, "readFileSync");
  assert.equal(treeFingerprint(root), first);
  assert.equal(read.mock.callCount(), 0);
});

test("full checks walk each directory once and log traversal and read time separately", (t) => {
  const { root, file } = typesDir(t);
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
  const second = path.join(nested, "extra.d.ts");
  fs.writeFileSync(second, "export type Extra = string;");
  const expectedFiles = readTree(root);
  const expected = filesFingerprint(expectedFiles);
  assert.equal(treeFingerprint(root), expected);

  const events: string[] = [];
  const log = createLogger({
    enabled: (level) => level === "debug",
    write: (_level, message) => events.push(message),
  });
  const scan = t.mock.method(fs, "readdirSync");
  const read = t.mock.method(fs, "readFileSync");
  for (const fresh of [true, false]) {
    let inspected: typeof expectedFiles | undefined;
    const inspect = fresh ? undefined : (files: typeof expectedFiles) => (inspected = files);
    assert.equal(treeFingerprint(root, log, fresh, inspect), expected);
    if (!fresh) assert.deepEqual(inspected, expectedFiles);
    assert.deepEqual(
      scan.mock.calls.map(({ arguments: [current] }) => current),
      [root, nested],
    );
    assert.deepEqual(read.mock.calls.map(({ arguments: [current] }) => current).sort(), [
      file,
      second,
    ]);
    assert.match(
      events.at(-1)!,
      /fingerprint\.types\.miss .*scans=1 reads=2 scanMs=\d+ readMs=\d+/,
    );
    scan.mock.resetCalls();
    read.mock.resetCalls();
  }
});

test("full checks inspect the file bytes without copying them", (t) => {
  const { root, file } = typesDir(t);
  const bytes = fs.readFileSync(file);
  t.mock.method(fs, "readFileSync", () => bytes);
  const expected = filesFingerprint([{ name: "index.d.ts", bytes }]);
  assert.equal(
    treeFingerprint(root, noLog, true, ([file]) => {
      assert.equal(file.bytes.buffer, bytes.buffer);
      assert.equal(file.bytes.byteOffset, bytes.byteOffset);
      assert.equal(file.bytes.byteLength, bytes.byteLength);
    }),
    expected,
  );
});

test("same-size edits preserving mtime invalidate through ctime or inode", (t) => {
  const { root, file } = typesDir(t);
  const first = treeFingerprint(root);
  const stat = fs.statSync(file);
  fs.writeFileSync(file, "export declare const value = 2;\n");
  fs.utimesSync(file, stat.atime, stat.mtime);
  const read = t.mock.method(fs, "readFileSync");
  const second = treeFingerprint(root);
  assert.notEqual(second, first);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(treeFingerprint(root), second);
  assert.equal(read.mock.callCount(), 1, "unchanged content reuses the updated cache");
});

test("a fresh check reads a rewritten file in traversal order", async (t) => {
  for (const changed of [false, true]) {
    await t.test(changed ? "different bytes" : "identical bytes", (t) => {
      const { root, file } = typesDir(t);
      const earlier = path.join(root, "a", "x.d.ts");
      const later = path.join(root, "a.d.ts");
      fs.mkdirSync(path.dirname(earlier));
      fs.writeFileSync(earlier, "export type Earlier = string;");
      fs.renameSync(file, later);
      const before = treeFingerprint(root, noLog, true);
      const replacement = `${root}.d.ts`;
      t.after(() => fs.rmSync(replacement, { force: true }));
      const oldContents = fs.readFileSync(later, "utf8");
      fs.writeFileSync(replacement, changed ? oldContents.replace("1", "2") : oldContents);
      const { atime, mtime } = fs.statSync(later);
      fs.utimesSync(replacement, atime, mtime);

      useNameOrderedDirectories(t);
      const read = fs.readFileSync;
      const readInOrder = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        const bytes = read(...args);
        if (args[0] === earlier) fs.renameSync(replacement, later);
        return bytes;
      });
      const after = treeFingerprint(root, noLog, true);
      assert.deepEqual(
        readInOrder.mock.calls.map(({ arguments: [name] }) => name),
        [earlier, later],
      );
      readInOrder.mock.restore();
      assert.equal(after, filesFingerprint(readTree(root)));
      assert.equal(after !== before, changed);
    });
  }
});

test("the exclusive retry hashes all live bytes in pathname order with bounded parallel reads", async (t) => {
  const { root, file } = typesDir(t);
  const nested = path.join(root, "a");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(root, "a.d.ts"), "export type Sibling = string;");
  for (let i = 29; i >= 0; i--)
    fs.writeFileSync(path.join(nested, `entry-${i}.d.ts`), `export type Entry = ${i};`);
  const original = treeFingerprint(root, undefined, true);
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, "export declare const value = 2;\n");
  fs.utimesSync(file, atime, mtime);
  const expected = treeFingerprint(root, undefined, true);
  assert.notEqual(expected, original);

  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  let time = 0;
  useNameOrderedDirectories(t);
  t.mock.method(performance, "now", () => (time += 20));
  assert.equal(await checkedTreeFingerprint(root, log), expected);
  assert.match(messages.at(-1)!, /fingerprint\.types\.retry .*scans=1 reads=32 readConcurrency=4/);
});

test("the exclusive retry detects slow files after a fast sample and times hashing separately", async (t) => {
  const { root } = typesDir(t);
  for (let i = 0; i < 39; i++)
    fs.writeFileSync(path.join(root, `entry-${i}.d.ts`), `export type Entry = ${i};`);
  const expected = treeFingerprint(root, undefined, true);

  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  let time = 0;
  let syncReads = 0;
  let hashMs = 0;
  const readFileSync = fs.readFileSync;
  const update = Hash.prototype.update;
  t.mock.method(performance, "now", () => time);
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
    if (typeof args[0] === "number" && ++syncReads > 16) time += 2;
    return readFileSync(...args);
  });
  t.mock.method(
    Hash.prototype,
    "update",
    function (this: Hash, ...args: Parameters<typeof update>) {
      time += 2;
      hashMs += 2;
      return Reflect.apply(update, this, args);
    },
  );

  assert.equal(await checkedTreeFingerprint(root, log), expected);
  assert.ok(syncReads > 16 && syncReads < 40);
  const timing = /reads=40 readConcurrency=4 .*readMs=(\d+) hashMs=(\d+)/.exec(messages.at(-1)!);
  assert.ok(timing);
  assert.equal(Number(timing[1]), (syncReads - 16) * 2);
  assert.equal(Number(timing[2]), hashMs);
});

test("fresh parallel evidence inspects the verified bytes and updates the metadata cache", async (t) => {
  const { root, file } = typesDir(t);
  for (let i = 0; i < 32; i++)
    fs.writeFileSync(path.join(root, `entry-${i}.d.ts`), `export type Entry = ${i};`);
  const original = treeFingerprint(root, noLog, true);
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, "export declare const value = 2;\n");
  fs.utimesSync(file, atime, mtime);
  const expected = filesFingerprint(readTree(root));
  assert.notEqual(expected, original);

  let time = 0;
  t.mock.method(performance, "now", () => ++time);
  const counts = trackAsyncFiles(t);
  let inspected: string | undefined;
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_, line) => messages.push(line) });
  const evidence = await readCheckedInstalledEvidence(root, log, {
    inspect: (files) => (inspected = filesFingerprint(files)),
    measureReads: true,
  });
  assert.equal(counts.peak, 4);
  assert.equal(counts.live, 0);
  assert.equal(inspected, expected);
  assert.equal(evidence.filesFingerprint, expected);
  assert.ok(evidence.fileReadMs! > 0);
  assert.match(
    messages.at(-1)!,
    /fingerprint\.types\.miss .*fresh=true .*reads=33 readConcurrency=4/,
  );
  const read = t.mock.method(fs, "readFileSync");
  assert.equal(treeFingerprint(root, log), expected);
  assert.equal(read.mock.callCount(), 0);
  assert.match(messages.at(-1)!, /fingerprint\.types\.hit .*reads=0/);
});

test("a slow group after the first sample does not restart a fresh read", async (t) => {
  const { root } = typesDir(t);
  for (let i = 0; i < 31; i++)
    fs.writeFileSync(path.join(root, `entry-${i}.d.ts`), `export type Entry = ${i};`);
  const expected = filesFingerprint(readTree(root));
  let time = 0;
  let reads = 0;
  t.mock.method(performance, "now", () => time);
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (++reads > 16) time += 1;
    return read(...args);
  });
  const counts = trackAsyncFiles(t);
  assert.equal((await readCheckedInstalledEvidence(root, noLog, {})).filesFingerprint, expected);
  assert.equal(reads, 32);
  assert.equal(counts.opened, 0);
});

test(
  "a failed parallel read waits for the other handles to close",
  { timeout: 5000 },
  async (t) => {
    const { root } = typesDir(t);
    for (let i = 0; i < 32; i++)
      fs.writeFileSync(path.join(root, `entry-${i}.d.ts`), `export type Entry = ${i};`);
    let time = 0;
    t.mock.method(performance, "now", () => ++time);
    let markBatchOpened!: () => void;
    let markFailedClosed!: () => void;
    let releaseSibling!: () => void;
    const batchOpened = new Promise<void>((resolve) => (markBatchOpened = resolve));
    const failedClosed = new Promise<void>((resolve) => (markFailedClosed = resolve));
    const siblingReleased = new Promise<void>((resolve) => (releaseSibling = resolve));
    let opened = 0;
    const counts = trackAsyncFiles(t, async (handle, index) => {
      if (++opened === 4) markBatchOpened();
      await batchOpened;
      if (index === 0) {
        handle.readFile = async () => {
          throw new Error("fixture read failed");
        };
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          markFailedClosed();
        };
      }
      if (index === 1) await siblingReleased;
    });
    let finished = false;
    const result = readCheckedInstalledEvidence(root, noLog, {}).then((evidence) => {
      finished = true;
      return evidence;
    });
    try {
      await failedClosed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(finished, false);
      assert.ok(counts.live > 0);
    } finally {
      releaseSibling();
    }
    assert.equal((await result).filesFingerprint, "");
    assert.deepEqual(counts, { opened: 4, live: 0, peak: 4 });
  },
);

test("the exclusive retry detects a file added after enumerating a nested directory", async (t) => {
  const { root } = typesDir(t);
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, "before.d.ts"), "export type Before = string;");
  const read = fs.readFileSync;
  let added = false;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (!added && typeof args[0] === "number") {
      added = true;
      fs.writeFileSync(path.join(nested, "after.d.ts"), "export type After = string;");
    }
    return read(...args);
  });
  const log = createLogger({ enabled: () => true, write: () => {} });
  await assert.rejects(
    checkedTreeFingerprint(root, log),
    /types directory changed during verification/,
  );
  assert.ok(added);
});

test("the exclusive retry detects a same-name replacement after the original file was read", async (t) => {
  const { root, file } = typesDir(t);
  fs.writeFileSync(path.join(root, "later.d.ts"), "export type Later = string;");
  const replacementDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-types-replacement-"));
  t.after(() => fs.rmSync(replacementDir, { recursive: true, force: true }));
  const replacement = path.join(replacementDir, path.basename(file));
  fs.writeFileSync(replacement, "export declare const value = 2;\n");
  const readFileSync = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
    if (typeof args[0] === "number" && ++reads === 2) fs.renameSync(replacement, file);
    return readFileSync(...args);
  });

  await assert.rejects(
    checkedTreeFingerprint(root, noLog),
    /types file changed during verification/,
  );
  assert.deepEqual(fs.readdirSync(root).sort(), ["index.d.ts", "later.d.ts"]);
});

test("the exclusive retry detects a same-size in-place edit after the bytes were read", async (t) => {
  const { root, file } = typesDir(t);
  for (let i = 0; i < 17; i++) fs.writeFileSync(path.join(root, `z-${i}.d.ts`), "export {};");
  const read = fs.readFileSync;
  const before = fs.lstatSync(file, { bigint: true });
  let edited = false;
  let elapsed = 0;
  t.mock.method(performance, "now", () => (elapsed += 1));
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (!edited && typeof args[0] === "number") {
      // Filesystems can assign equal ctime to consecutive writes within one clock tick.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      fs.writeFileSync(file, "export declare const value = 2;\n");
      fs.utimesSync(file, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
      edited = true;
    }
    return bytes;
  });
  await assert.rejects(
    checkedTreeFingerprint(root, noLog),
    /types file changed during verification/,
  );
  assert.ok(edited);
  const after = fs.lstatSync(file, { bigint: true });
  assert.deepEqual(
    [after.dev, after.ino, after.size, after.mtimeNs],
    [before.dev, before.ino, before.size, before.mtimeNs],
  );
  assert.notEqual(after.ctimeNs, before.ctimeNs);
});

test("the exclusive retry detects a previously skipped entry becoming a regular file", async (t) => {
  for (const coarse of [false, true]) {
    await t.test(
      coarse ? "directory timestamps match" : "directory timestamps change",
      async (t) => {
        const { root } = typesDir(t);
        const entry = path.join(root, "later.d.ts");
        fs.writeFileSync(entry, "");
        fs.utimesSync(root, 100, 100);
        let replaced = false;
        const lstat = fs.lstatSync;
        const initialDirectory = lstat(root, { bigint: true });
        t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
          const stat = lstat(...args);
          if (coarse && args[0] === root && stat && "mtimeNs" in stat) return initialDirectory;
          if (args[0] === entry && !replaced && stat) stat.isFile = () => false;
          return stat;
        });
        const read = fs.readFileSync;
        t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
          const bytes = read(...args);
          if (!replaced && typeof args[0] === "number") {
            fs.unlinkSync(entry);
            fs.writeFileSync(entry, "export type Added = number;");
            replaced = true;
          }
          return bytes;
        });
        const directories = t.mock.method(fs, "readdirSync");
        await assert.rejects(
          checkedTreeFingerprint(root, noLog),
          /types directory changed during verification/,
        );
        assert.ok(replaced);
        assert.equal(directories.mock.callCount(), 2);
      },
    );
  }
});

test("exclusive recovery rechecks a file edited after reading it on the second pass", async (t) => {
  const { root, file } = typesDir(t);
  const later = path.join(root, "z.d.ts");
  fs.writeFileSync(later, "export type Later = string;");
  const read = fs.readFileSync;
  let firstFileReads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (typeof args[0] === "number" && bytes.toString().startsWith("export declare const")) {
      firstFileReads++;
      if (firstFileReads === 1) fs.utimesSync(later, 100, 100);
      if (firstFileReads === 2) fs.writeFileSync(file, "export declare const value = 20;\n");
    }
    return bytes;
  });
  const evidence = await readCheckedInstalledEvidence(root, noLog);
  assert.equal(firstFileReads, 2);
  assert.equal(evidence.filesFingerprint, "");
});

test("a metadata error in an adaptive batch does not mask another file's read error", async (t) => {
  const { root } = typesDir(t);
  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(path.join(root, `entry-${String(i).padStart(2, "0")}.d.ts`), "export {};");
  }
  const changed = path.join(root, "entry-16.d.ts");
  const unreadable = path.join(root, "entry-17.d.ts");
  const open = fs.promises.open;
  let changedOnce = false;
  let failedOnce = false;
  const mocked = t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
    if (args[0] === changed && !changedOnce) {
      changedOnce = true;
      fs.utimesSync(changed, 100, 100);
    }
    if (args[0] === unreadable && !failedOnce) {
      failedOnce = true;
      throw Object.assign(new Error("fixture EIO"), { code: "EIO" });
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  let elapsed = 0;
  t.mock.method(performance, "now", () => (elapsed += 1));
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_, line) => messages.push(line) });
  const evidence = await readCheckedInstalledEvidence(root, log);
  assert.ok(changedOnce && failedOnce);
  assert.equal(evidence.filesFingerprint, "");
  assert.ok(messages.some((line) => /types\.installed\.read-failed .*\bcode=EIO\b/.test(line)));
  assert.ok(!messages.some((line) => line.startsWith("fingerprint.types.retry.metadata-changed ")));
});

test("a metadata error in the final check does not mask a later file replacement", async (t) => {
  const { root, file } = typesDir(t);
  const later = path.join(root, "z.d.ts");
  const laterContents = "export type Later = string;";
  fs.writeFileSync(later, laterContents);
  const replacementDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-types-replacement-"));
  t.after(() => fs.rmSync(replacementDir, { recursive: true, force: true }));
  const replacement = path.join(replacementDir, "z.d.ts");
  fs.writeFileSync(replacement, laterContents);

  const read = fs.readFileSync;
  let edited = false;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (!edited && typeof args[0] === "number" && bytes.toString() === laterContents) {
      fs.utimesSync(file, 100, 100);
      fs.renameSync(replacement, later);
      edited = true;
    }
    return bytes;
  });
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_, line) => messages.push(line) });
  const evidence = await readCheckedInstalledEvidence(root, log);
  assert.ok(edited);
  assert.equal(evidence.filesFingerprint, "");
  assert.ok(messages.some((line) => line.startsWith("types.installed.read-failed ")));
  assert.ok(!messages.some((line) => line.startsWith("fingerprint.types.retry.metadata-changed ")));
});

test("a metadata error while reading does not mask a later file replacement", async (t) => {
  for (const parallel of [false, true]) {
    await t.test(parallel ? "in a later batch" : "in the sequential sample", async (t) => {
      const { root, file } = typesDir(t);
      const early = parallel ? path.join(root, "entry-16.d.ts") : file;
      const later = path.join(root, "z.d.ts");
      const laterContents = "export type Later = string;";
      fs.writeFileSync(later, laterContents);
      if (parallel) {
        for (let i = 0; i < 20; i++) {
          fs.writeFileSync(
            path.join(root, `entry-${String(i).padStart(2, "0")}.d.ts`),
            "export {};",
          );
        }
      }
      const replacementDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-types-replacement-"));
      t.after(() => fs.rmSync(replacementDir, { recursive: true, force: true }));
      const replacement = path.join(replacementDir, "z.d.ts");
      fs.writeFileSync(replacement, laterContents);
      let replaced = false;
      const replaceOnEarlyOpen = (opened: unknown) => {
        if (!replaced && opened === early) {
          fs.utimesSync(early, 100, 100);
          fs.renameSync(replacement, later);
          replaced = true;
        }
      };
      if (parallel) {
        const open = fs.promises.open;
        const mocked = t.mock.method(fs.promises, "open", (...args: Parameters<typeof open>) => {
          replaceOnEarlyOpen(args[0]);
          return open(...args);
        });
        syncBuiltinESMExports();
        t.after(() => {
          mocked.mock.restore();
          syncBuiltinESMExports();
        });
        let elapsed = 0;
        t.mock.method(performance, "now", () => (elapsed += 1));
      } else {
        const open = fs.openSync;
        t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
          replaceOnEarlyOpen(args[0]);
          return open(...args);
        });
      }
      const messages: string[] = [];
      const log = createLogger({ enabled: () => true, write: (_, line) => messages.push(line) });
      const evidence = await readCheckedInstalledEvidence(root, log);
      assert.ok(replaced);
      assert.equal(evidence.filesFingerprint, "");
      assert.ok(
        !messages.some((line) => line.startsWith("fingerprint.types.retry.metadata-changed ")),
      );
    });
  }
});

test("exclusive verification retries once when a file's metadata changes", async (t) => {
  for (const change of ["timestamps", "bytes", "timestamps on both passes"] as const) {
    await t.test(change, async (t) => {
      const { root } = typesDir(t);
      const later = path.join(root, "z.d.ts");
      fs.writeFileSync(later, "export type Value = 1;");
      const expected = treeFingerprint(root, noLog, true);
      const messages: string[] = [];
      const log = createLogger({ enabled: () => true, write: (_, line) => messages.push(line) });
      let touches = 0;
      const read = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        const bytes = read(...args);
        if (
          typeof args[0] === "number" &&
          bytes.toString().startsWith("export declare const") &&
          touches < (change === "timestamps on both passes" ? 2 : 1)
        ) {
          if (change === "bytes") fs.writeFileSync(later, "export type Value = 2;");
          const time = 100 + touches++;
          fs.utimesSync(later, time, time);
        }
        return bytes;
      });

      const evidence = await readCheckedInstalledEvidence(root, log);
      assert.equal(touches, change === "timestamps on both passes" ? 2 : 1);
      assert.equal(
        messages.filter((line) => /fingerprint\.types\.retry\.metadata-changed /.test(line)).length,
        1,
      );
      if (change === "timestamps on both passes") {
        assert.equal(evidence.filesFingerprint, "");
      } else {
        assert.equal(evidence.filesFingerprint, treeFingerprint(root, noLog, true));
        if (change === "timestamps") assert.equal(evidence.filesFingerprint, expected);
        else assert.notEqual(evidence.filesFingerprint, expected);
      }
    });
  }
});

test("the evidence worker reports file read time separately and fully rereads on retry", async (t) => {
  const { root, file } = typesDir(t);
  const prepared = await readInstalledEvidenceAsync(
    root,
    noLog,
    true,
    undefined,
    undefined,
    undefined,
    true,
  );
  assert.equal(typeof prepared.fileReadMs, "number");
  assert.ok(prepared.fileReadMs! >= 0);
  fs.writeFileSync(file, "export declare const value = 2;\n");
  const messages: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => messages.push(line) });
  const retry = await readInstalledEvidenceForRetryAsync(root, log);
  assert.notEqual(retry.filesFingerprint, prepared.filesFingerprint);
  assert.equal(retry.filesFingerprint, treeFingerprint(root, undefined, true));
  assert.ok(messages.some((line) => /fingerprint\.types\.retry .*reads=1/.test(line)));
});

test("size, mtime, added and removed nested files invalidate the fingerprint", (t) => {
  const { root, file } = typesDir(t);
  let previous = treeFingerprint(root);
  const changed = () => {
    const next = treeFingerprint(root);
    assert.notEqual(next, previous);
    assert.equal(next, filesFingerprint(readTree(root)));
    previous = next;
  };
  const stat = fs.statSync(file);
  fs.writeFileSync(file, "export declare const value = 2;\n");
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 1000));
  changed();
  fs.appendFileSync(file, "// changed size\n");
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 1000));
  changed();
  fs.mkdirSync(path.join(root, "nested"));
  const nested = path.join(root, "nested", "extra.d.ts");
  fs.writeFileSync(nested, "export declare const extra: string;\n");
  changed();
  fs.unlinkSync(nested);
  changed();
});

test("entry symlinks are rejected after a cache hit was primed", (t) => {
  const { root, file } = typesDir(t);
  treeFingerprint(root);
  fs.symlinkSync(file, path.join(root, "link.d.ts"));
  assert.throws(() => treeFingerprint(root), /unzip: symlink link\.d\.ts/);
  assert.throws(() => treeFingerprint(root, undefined, true), /unzip: symlink link\.d\.ts/);
});

test("a root replaced with a symlink is rejected even when file stamps match", (t) => {
  const { root } = typesDir(t);
  treeFingerprint(root);
  const moved = `${root}-moved`;
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  fs.renameSync(root, moved);
  fs.symlinkSync(moved, root, "dir");
  assert.throws(() => treeFingerprint(root), /unzip: symlink types directory/);
});

test("missing and empty trees keep the readTree empty fingerprint", (t) => {
  const { root, file } = typesDir(t);
  assert.equal(treeFingerprint(path.join(root, "missing")), filesFingerprint([]));
  fs.unlinkSync(file);
  assert.equal(treeFingerprint(root), filesFingerprint([]));
});
