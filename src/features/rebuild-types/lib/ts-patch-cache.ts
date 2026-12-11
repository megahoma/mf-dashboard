import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { isRecord } from "../../../shared/lib/record.ts";
import type { LogFields } from "../../../shared/models/logging.ts";

export const TS_PATCH_CACHE_EVENT = "types.rebuild.tspc-cache";
const moduleFile = "patched.tsc.js";
const maxModuleBytes = 32 * 1024 * 1024;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export type TsPatchCache = {
  root: string;
  directory: string;
  report?: (profile: LogFields) => void;
};

type PatchIdentity = { key: string; originalHash: string };

async function readRegularFile(file: string, limit: number) {
  const handle = await open(file, readFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
      throw new Error("Unverified ts-patch cache file");
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error("ts-patch cache file changed");
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function assertPatchHeader(bytes: Buffer, originalHash: string) {
  const header = bytes.subarray(0, 4096).toString("utf8");
  const match = /^\/\/\/ tsp-module:\r?\n([\s\S]+?)\r?\n\/\/\/ :tsp-module\r?\n/.exec(header);
  const detail: unknown = match && JSON.parse(match[1].replace(/^\/\/\/ /gm, ""));
  if (
    !isRecord(detail) ||
    detail.tsVersion !== "5.9.3" ||
    detail.tspVersion !== "3.3.0" ||
    detail.moduleName !== "tsc.js" ||
    detail.originalHash !== originalHash
  )
    throw new Error("Unverified ts-patch cache header");
}

export async function prepareTsPatchCache(
  cache: TsPatchCache,
  fingerprint: () => Promise<PatchIdentity>,
) {
  const started = performance.now();
  const report = (action: string, fields: LogFields = {}) => cache.report?.({ action, ...fields });
  let identity: PatchIdentity;
  try {
    identity = await fingerprint();
  } catch {
    report("fallback", {
      reason: "unverified-toolchain",
      durationMs: Math.round(performance.now() - started),
    });
    return;
  }
  const { key, originalHash } = identity;
  const keyMs = Math.round(performance.now() - started);
  const cacheKey = key.slice(0, 12);
  const source = path.join(cache.root, key);
  const rejected = `${source}.rejected`;
  const skipRejected = async () => {
    try {
      await lstat(rejected);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return false;
      throw error;
    }
    report("skipped", { reason: "snapshot-rejected", cacheKey, keyMs });
    return true;
  };
  const directory = path.join(cache.directory, originalHash);
  const local = path.join(directory, moduleFile);
  if (
    await lstat(local).then(
      () => true,
      () => false,
    )
  ) {
    report("skipped", { reason: "private-cache-warm", cacheKey, keyMs });
    return;
  }
  const copyStarted = performance.now();
  let hit = false;
  try {
    if (await skipRejected()) return;
    const stat = await lstat(source);
    if (!stat.isDirectory()) throw new Error("Unverified ts-patch snapshot");
    const bytes = await readRegularFile(path.join(source, moduleFile), maxModuleBytes);
    const digest = await readRegularFile(path.join(source, "sha256"), 64);
    assertPatchHeader(bytes, originalHash);
    if (sha256(bytes) !== digest.toString("utf8")) throw new Error("ts-patch snapshot changed");
    await mkdir(directory, { recursive: true });
    const temporary = path.join(directory, randomUUID());
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      if (await skipRejected()) return;
      await rename(temporary, local);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    hit = true;
    report("hit", {
      cacheKey,
      keyMs,
      copyMs: Math.round(performance.now() - copyStarted),
      bytes: bytes.length,
    });
  } catch (error) {
    const missing = isRecord(error) && error.code === "ENOENT";
    report(missing ? "miss" : "fallback", {
      reason: missing ? "no-snapshot" : "snapshot-unavailable",
      cacheKey,
      keyMs,
      copyMs: Math.round(performance.now() - copyStarted),
    });
  }
  return {
    hit,
    async reject() {
      try {
        await mkdir(rejected);
        report("rejected", { reason: "seeded-probe-failed", cacheKey });
      } catch (error) {
        if (!isRecord(error) || error.code !== "EEXIST")
          report("reject-failed", { reason: "marker-unavailable", cacheKey });
      }
    },
    async save() {
      if (
        hit ||
        (await lstat(source).then(
          () => true,
          () => false,
        ))
      )
        return;
      const publishStarted = performance.now();
      let temporary: string | undefined;
      try {
        const bytes = await readRegularFile(local, maxModuleBytes);
        assertPatchHeader(bytes, originalHash);
        if ((await fingerprint()).key !== key) throw new Error("ts-patch toolchain changed");
        temporary = await mkdtemp(path.join(cache.root, "seed-"));
        await writeFile(path.join(temporary, moduleFile), bytes, { mode: 0o600 });
        await writeFile(path.join(temporary, "sha256"), sha256(bytes), { mode: 0o600 });
        await rename(temporary, source);
        report("stored", {
          cacheKey,
          bytes: bytes.length,
          storeMs: Math.round(performance.now() - publishStarted),
        });
      } catch {
        if (
          !(await lstat(source).then(
            () => true,
            () => false,
          ))
        )
          report("skipped", { reason: "unverified-snapshot", cacheKey });
      } finally {
        if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
