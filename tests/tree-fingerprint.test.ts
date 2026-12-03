import assert from "node:assert/strict";
import { Hash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readInstalledEvidenceAsync,
  readInstalledEvidenceForRetryAsync,
} from "../src/entities/federated-types/lib/evidence-worker-client.mts";
import {
  retryTreeFingerprint,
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

test("the exclusive retry hashes all live bytes in pathname order with bounded parallel reads", async (t) => {
  const { root, file } = typesDir(t);
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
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
  t.mock.method(performance, "now", () => (time += 20));
  assert.equal(await retryTreeFingerprint(root, log), expected);
  assert.match(messages.at(-1)!, /fingerprint\.types\.retry .*scans=1 reads=31 readConcurrency=4/);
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

  assert.equal(await retryTreeFingerprint(root, log), expected);
  assert.ok(syncReads > 16 && syncReads < 40);
  const timing = /reads=40 readConcurrency=4 .*readMs=(\d+) hashMs=(\d+)/.exec(messages.at(-1)!);
  assert.ok(timing);
  assert.equal(Number(timing[1]), (syncReads - 16) * 2);
  assert.equal(Number(timing[2]), hashMs);
});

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
  await assert.rejects(retryTreeFingerprint(root, log), /types directory changed during the retry/);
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

  await assert.rejects(retryTreeFingerprint(root, noLog), /types file changed during the retry/);
  assert.deepEqual(fs.readdirSync(root).sort(), ["index.d.ts", "later.d.ts"]);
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
