import fs from "node:fs";
import path from "node:path";
import { noLog } from "../../../shared/config/logging.ts";
import { filesFingerprint } from "../../../shared/lib/fingerprint.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { walkTreeFiles, type readTree } from "./types-tree.ts";

const cache = new Map<string, { stamp: string; fingerprint: string }>();

export function treeFingerprint(
  dir: string,
  log: LogContext = noLog,
  fresh = false,
  inspect?: (files: ReturnType<typeof readTree>, fingerprint: string) => void,
): string {
  const root = path.resolve(dir);
  const timed = log.enabled?.("debug") !== false;
  const started = timed ? performance.now() : 0;
  const hit = fresh || inspect ? undefined : cache.get(root);
  const rows: string[] = [];
  if (hit) {
    walkTreeFiles(root, (name, _full, stat) => rows.push(fileStamp(name, stat)));
    if (hit.stamp === rows.sort().join("\n")) {
      log.event("debug", "fingerprint.types.hit", {
        path: root,
        scans: 1,
        reads: 0,
        scanMs: timed ? Math.round(performance.now() - started) : undefined,
        readMs: 0,
      });
      return hit.fingerprint;
    }
    rows.length = 0;
  }

  const files: ReturnType<typeof readTree> = [];
  let readMs = 0;
  walkTreeFiles(root, (name, full, stat) => {
    rows.push(fileStamp(name, stat));
    const readStarted = timed ? performance.now() : 0;
    files.push({ name, bytes: new Uint8Array(fs.readFileSync(full)) });
    if (timed) readMs += performance.now() - readStarted;
  });
  const stamp = rows.sort().join("\n");
  const scanMs = timed ? Math.round(performance.now() - started - readMs) : undefined;
  const fingerprint = filesFingerprint(files);
  inspect?.(files, fingerprint);
  log.event("debug", "fingerprint.types.miss", {
    path: root,
    fresh,
    scans: hit ? 2 : 1,
    reads: files.length,
    scanMs,
    readMs: timed ? Math.round(readMs) : undefined,
  });
  cache.set(root, { stamp, fingerprint });
  return fingerprint;
}

function fileStamp(name: string, stat: fs.Stats): string {
  return `${name}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.ino}`;
}
