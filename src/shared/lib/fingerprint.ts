import { createHash, type Hash } from "node:crypto";

export function updateFilesFingerprint(hash: Hash, name: string, bytes: Uint8Array): void {
  hash.update(name);
  hash.update("\0");
  hash.update(bytes);
  hash.update("\0");
}

export function filesFingerprint(files: readonly { name: string; bytes: Uint8Array }[]): string {
  const ordered = [...files].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const hash = createHash("sha256");
  for (const { name, bytes } of ordered) updateFilesFingerprint(hash, name, bytes);
  return hash.digest("hex");
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
