import { createHash } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { noLog } from "../../../shared/config/logging.ts";
import { filesFingerprint, updateFilesFingerprint } from "../../../shared/lib/fingerprint.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { walkTypesFiles, type readTree } from "./types-tree.ts";

const cache = new Map<string, { stamp: string; fingerprint: string }>();
const readBatchLimit = 4;
const readSampleSize = 16;
const slowReadMsPerFile = 0.25;
const readFlags =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

type CheckedTypeFile = { name: string; full: string; stat: fs.BigIntStats };

const lstat = (file: string) => fs.lstatSync(file, { bigint: true });

export class TypesFileMetadataChanged extends Error {}
export class SlowTypesRead extends Error {
  readonly readMs: number;

  constructor(readMs: number) {
    super("Installed declaration reads are slow");
    this.readMs = readMs;
  }
}

type FingerprintInspection = (files: ReturnType<typeof readTree>, fingerprint: string) => void;

export async function checkedTreeFingerprint(
  root: string,
  log: LogContext,
  fresh?: {
    inspect?: FingerprintInspection;
    measureReads?: (durationMs: number) => void;
    probeReadMs: number;
  },
): Promise<string> {
  const started = performance.now();
  const rootStat = lstat(root);
  const files: CheckedTypeFile[] = [];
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
  const inspected = fresh?.inspect && ([] as ReturnType<typeof readTree>);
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
    inspected?.push({ name, bytes });
    hashMs += performance.now() - started;
  };
  let next = 0;
  let readConcurrency: number;
  try {
    while (!fresh && next < files.length) {
      const end = Math.min(next + readSampleSize, files.length);
      const count = end - next;
      const previousReadMs = readMs;
      for (; next < end; next++) {
        const file = files[next];
        const started = performance.now();
        let bytes: Buffer | undefined;
        try {
          bytes = readTypeFileSync(file);
        } catch (error) {
          deferMetadataChange(error);
        } finally {
          readMs += performance.now() - started;
        }
        if (bytes) hashFile(file.name, bytes);
      }
      if (files.length - next > 1 && readMs - previousReadMs > count * slowReadMsPerFile) break;
    }
    readConcurrency = Math.min(readBatchLimit, Math.max(1, files.length - next));
    for (; next < files.length; next += readConcurrency) {
      const batch = files.slice(next, next + readConcurrency);
      const started = performance.now();
      const reads = await Promise.allSettled(batch.map(readTypeFile));
      readMs += performance.now() - started;
      for (const [index, read] of reads.entries()) {
        if (read.status === "rejected") deferMetadataChange(read.reason);
        else hashFile(batch[index].name, read.value);
      }
    }
  } finally {
    fresh?.measureReads?.(readMs);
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
      verifyTypeFile(file, lstat(file.full));
    } catch (error) {
      deferMetadataChange(error);
    }
  }
  if (metadataChange) throw metadataChange;

  const digestStarted = performance.now();
  const fingerprint = hash.digest("hex");
  hashMs += performance.now() - digestStarted;
  if (inspected) fresh?.inspect?.(inspected, fingerprint);
  if (fresh) {
    const stamp = files.map(({ name, stat }) => fileStamp(name, stat)).join("\n");
    cache.set(path.resolve(root), { stamp, fingerprint });
  }
  const debug = !fresh || log.enabled?.("debug") !== false;
  log.event("debug", fresh ? "fingerprint.types.miss" : "fingerprint.types.retry", {
    path: root,
    fresh: fresh && true,
    scans: 1,
    reads: files.length,
    readConcurrency,
    probeReadMs: fresh && Math.round(fresh.probeReadMs),
    scanMs: debug ? Math.round(scanned - started) : undefined,
    readMs: debug || fresh?.measureReads ? Math.round(readMs) : undefined,
    hashMs: debug ? Math.round(hashMs) : undefined,
    directoryCheckMs: debug ? Math.round(fileCheckStarted - directoryCheckStarted) : undefined,
    fileCheckMs: debug ? Math.round(digestStarted - fileCheckStarted) : undefined,
  });
  return fingerprint;
}

function verifyTypeFile(file: CheckedTypeFile, opened: fs.BigIntStats): void {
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

function readTypeFileSync(file: CheckedTypeFile): Buffer {
  const fd = fs.openSync(file.full, readFlags);
  try {
    verifyTypeFile(file, fs.fstatSync(fd, { bigint: true }));
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function readTypeFile(file: CheckedTypeFile): Promise<Buffer> {
  const handle = await open(file.full, readFlags);
  try {
    verifyTypeFile(file, await handle.stat({ bigint: true }));
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function treeFingerprint(
  dir: string,
  log: LogContext = noLog,
  fresh = false,
  inspect?: FingerprintInspection,
  measureReads?: (durationMs: number) => void,
  probeSlowReads?: true,
): string {
  const root = path.resolve(dir);
  const debug = log.enabled?.("debug") !== false;
  const reportTimes = measureReads !== undefined || debug;
  const measureRead = probeSlowReads || reportTimes;
  const started = reportTimes ? performance.now() : 0;
  const hit = fresh || inspect ? undefined : cache.get(root);
  const rows: string[] = [];
  if (hit) {
    walkTypesFiles(root, lstat, (name, _full, stat) => rows.push(fileStamp(name, stat)));
    if (hit.stamp === rows.sort().join("\n")) {
      measureReads?.(0);
      log.event("debug", "fingerprint.types.hit", {
        path: root,
        scans: 1,
        reads: 0,
        scanMs: reportTimes ? Math.round(performance.now() - started) : undefined,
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
    walkTypesFiles(root, lstat, (name, full, stat) => {
      if (
        probeSlowReads &&
        files.length === readSampleSize &&
        readMs > readSampleSize * slowReadMsPerFile
      )
        throw new SlowTypesRead(readMs);
      rows.push(fileStamp(name, stat));
      const readStarted = measureRead ? performance.now() : 0;
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(full);
      } finally {
        if (measureRead) readMs += performance.now() - readStarted;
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
  const hashStarted = reportTimes ? performance.now() : undefined;
  const fingerprint = filesFingerprint(files);
  const hashMs =
    debug && hashStarted !== undefined ? Math.round(performance.now() - hashStarted) : undefined;
  inspect?.(files, fingerprint);
  log.event("debug", "fingerprint.types.miss", {
    path: root,
    fresh,
    scans: hit ? 2 : 1,
    reads: files.length,
    readConcurrency: probeSlowReads ? 1 : undefined,
    scanMs: hashStarted === undefined ? undefined : Math.round(hashStarted - started - readMs),
    readMs: reportTimes ? Math.round(readMs) : undefined,
    hashMs,
  });
  cache.set(root, { stamp, fingerprint });
  return fingerprint;
}

function fileStamp(name: string, stat: fs.BigIntStats): string {
  return `${name}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.dev}\0${stat.ino}`;
}
