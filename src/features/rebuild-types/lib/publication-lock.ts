import { readSync, writeSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

export const PUBLICATION_FD = 4;
export const OUTPUT_RECOVERY_RECORD = "output-recovery";

export function outputRecoveryPrefix(stagingDirectory: string): string {
  return path.join(
    path.dirname(stagingDirectory),
    `.mf-output-backup-${path.basename(stagingDirectory)}-`,
  );
}

export function discardOutputRecovery(directory: string): void {
  void rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
}

export function claimPublication(fd: number, side: "cancel" | "write"): boolean {
  const [own, other] = side === "cancel" ? [0, 1] : [1, 0];
  const flag = Buffer.from([1]);
  // Set our flag first so a simultaneous claim can never let both sides proceed.
  if (writeSync(fd, flag, 0, 1, own) !== 1 || readSync(fd, flag, 0, 1, other) !== 1)
    throw new Error("Could not update the type publication lock");
  return flag[0] === 0;
}
