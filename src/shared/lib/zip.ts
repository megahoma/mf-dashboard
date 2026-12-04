import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";

export function hasZipPrefix(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

export function fileRevision({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

export async function readZipSnapshot(zipPath: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const file = await open(zipPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) throw new Error(`types ZIP path is not a file: ${zipPath}`);
      const bytes = await file.readFile({ signal });
      const revision = fileRevision(before);
      // Only associate the bytes with a revision if the opened file stayed stable while reading.
      const after = fileRevision(await file.stat({ bigint: true }));
      return { bytes, revision: after === revision ? revision : null };
    } finally {
      await file.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
