import { createHash } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { noLog } from "../../../shared/config/logging.ts";
import { filesFingerprint, updateFilesFingerprint } from "../../../shared/lib/fingerprint.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { walkTreeFiles, walkTypesFiles, type readTree } from "./types-tree.ts";

const cache = new Map<string, { stamp: string; fingerprint: string }>();
const retryReadBatch = 4;
const retryReadSample = 16;
const slowReadMsPerFile = 0.25;
const readFlags =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

type RetryTypeFile = { name: string; full: string; stat: fs.BigIntStats };

const lstat = (file: string) => fs.lstatSync(file, { bigint: true });

export class TypesFileMetadataChanged extends Error {}

export async function retryTreeFingerprint(root: string, log: LogContext): Promise<string> {
  const started = performance.now();
  const rootStat = lstat(root);
  const files: RetryTypeFile[] = [];
  const directories: { full: string; names: string[]; stat: fs.BigIntStats }[] = [];
  const skippedEntries = new Map<string, string[]>();
  walkTypesFiles(
    root,
    lstat,
    (name, full, stat) => files.push({ name, full, stat }),
    (full, names, stat = rootStat) => directories.push({ full, names, stat }),
    (directory, name) => {
      const entries = skippedEntries.get(directory);
      if (entries) entries.push(name);
      else skippedEntries.set(directory, [name]);
    },
  );
  files.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const scanned = performance.now();
  const hash = createHash("sha256");
  let readMs = 0;
  let hashMs = 0;
  let metadataChange: TypesFileMetadataChanged | undefined;
  const deferMetadataChange = (error: unknown) => {
    if (!(error instanceof TypesFileMetadataChanged)) throw error;
    metadataChange ??= error;
  };
  const hashFile = (name: string, bytes: Buffer) => {
    const started = performance.now();
    updateFilesFingerprint(hash, name, bytes);
    hashMs += performance.now() - started;
  };
  let next = 0;
  while (next < files.length) {
    const end = Math.min(next + retryReadSample, files.length);
    const count = end - next;
    const previousReadMs = readMs;
    for (; next < end; next++) {
      const file = files[next];
      const started = performance.now();
      let bytes: Buffer | undefined;
      try {
        bytes = readRetryFileSync(file);
      } catch (error) {
        deferMetadataChange(error);
      }
      readMs += performance.now() - started;
      if (bytes) hashFile(file.name, bytes);
    }
    if (files.length - next > 1 && readMs - previousReadMs > count * slowReadMsPerFile) break;
  }
  const readConcurrency = Math.min(retryReadBatch, Math.max(1, files.length - next));
  for (; next < files.length; next += readConcurrency) {
    const batch = files.slice(next, next + readConcurrency);
    const started = performance.now();
    const reads = await Promise.allSettled(batch.map(readRetryFile));
    readMs += performance.now() - started;
    for (const [index, read] of reads.entries()) {
      if (read.status === "rejected") deferMetadataChange(read.reason);
      else hashFile(batch[index].name, read.value);
    }
  }
  if (!directories.length) throw new Error("unzip: types directory changed during verification");
  const directoryCheckStarted = performance.now();
  for (const { full, names, stat } of directories) {
    const after = lstat(full);
    if (!after.isDirectory() || after.dev !== stat.dev || after.ino !== stat.ino)
      throw new Error("unzip: types directory changed during verification");
    const current = fs.readdirSync(full).sort();
    if (names.length !== current.length || names.sort().some((name, i) => name !== current[i]))
      throw new Error("unzip: types directory changed during verification");
    for (const name of skippedEntries.get(full) ?? []) {
      const entry = lstat(path.join(full, name));
      if (entry.isFile() || entry.isDirectory() || entry.isSymbolicLink())
        throw new Error("unzip: types directory changed during verification");
    }
  }
  const fileCheckStarted = performance.now();
  for (const file of files) {
    try {
      verifyRetryFile(file, lstat(file.full));
    } catch (error) {
      deferMetadataChange(error);
    }
  }
  if (metadataChange) throw metadataChange;

  const digestStarted = performance.now();
  const fingerprint = hash.digest("hex");
  hashMs += performance.now() - digestStarted;
  log.event("debug", "fingerprint.types.retry", {
    path: root,
    scans: 1,
    reads: files.length,
    readConcurrency,
    scanMs: Math.round(scanned - started),
    readMs: Math.round(readMs),
    hashMs: Math.round(hashMs),
    directoryCheckMs: Math.round(fileCheckStarted - directoryCheckStarted),
    fileCheckMs: Math.round(digestStarted - fileCheckStarted),
  });
  return fingerprint;
}

function verifyRetryFile(file: RetryTypeFile, opened: fs.BigIntStats): void {
  const sameFile =
    opened.isFile() &&
    opened.dev === file.stat.dev &&
    opened.ino === file.stat.ino &&
    opened.size === file.stat.size;
  if (sameFile && opened.mtimeNs === file.stat.mtimeNs && opened.ctimeNs === file.stat.ctimeNs)
    return;
  const message = `unzip: types file changed during verification: ${file.name}`;
  throw sameFile ? new TypesFileMetadataChanged(message) : new Error(message);
}

function readRetryFileSync(file: RetryTypeFile): Buffer {
  const fd = fs.openSync(file.full, readFlags);
  try {
    verifyRetryFile(file, fs.fstatSync(fd, { bigint: true }));
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function readRetryFile(file: RetryTypeFile): Promise<Buffer> {
  const handle = await open(file.full, readFlags);
  try {
    verifyRetryFile(file, await handle.stat({ bigint: true }));
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function treeFingerprint(
  dir: string,
  log: LogContext = noLog,
  fresh = false,
  inspect?: (files: ReturnType<typeof readTree>, fingerprint: string) => void,
  measureReads?: (durationMs: number) => void,
): string {
  const root = path.resolve(dir);
  const debug = log.enabled?.("debug") !== false;
  const timed = measureReads !== undefined || debug;
  const started = timed ? performance.now() : 0;
  const hit = fresh || inspect ? undefined : cache.get(root);
  const rows: string[] = [];
  if (hit) {
    walkTreeFiles(root, (name, _full, stat) => rows.push(fileStamp(name, stat)));
    if (hit.stamp === rows.sort().join("\n")) {
      measureReads?.(0);
      log.event("debug", "fingerprint.types.hit", {
        path: root,
        scans: 1,
        reads: 0,
        scanMs: timed ? Math.round(performance.now() - started) : undefined,
        readMs: 0,
        hashMs: debug ? 0 : undefined,
      });
      return hit.fingerprint;
    }
    rows.length = 0;
  }

  const files: ReturnType<typeof readTree> = [];
  let readMs = 0;
  try {
    walkTreeFiles(root, (name, full, stat) => {
      rows.push(fileStamp(name, stat));
      const readStarted = timed ? performance.now() : 0;
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(full);
      } finally {
        if (timed) readMs += performance.now() - readStarted;
      }
      files.push({
        name,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
    });
  } finally {
    measureReads?.(readMs);
  }
  const stamp = rows.sort().join("\n");
  const hashStarted = timed ? performance.now() : undefined;
  const fingerprint = filesFingerprint(files);
  const hashMs =
    debug && hashStarted !== undefined ? Math.round(performance.now() - hashStarted) : undefined;
  inspect?.(files, fingerprint);
  log.event("debug", "fingerprint.types.miss", {
    path: root,
    fresh,
    scans: hit ? 2 : 1,
    reads: files.length,
    scanMs: hashStarted === undefined ? undefined : Math.round(hashStarted - started - readMs),
    readMs: timed ? Math.round(readMs) : undefined,
    hashMs,
  });
  cache.set(root, { stamp, fingerprint });
  return fingerprint;
}

function fileStamp(name: string, stat: fs.Stats): string {
  return `${name}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.ino}`;
}
