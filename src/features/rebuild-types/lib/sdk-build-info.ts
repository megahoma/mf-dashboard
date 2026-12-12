import fs from "node:fs";
import path from "node:path";

// Only the SDK's standard cache belongs here. Never use a tsBuildInfoFile path
// from the project, a compiler argument or the generated project.
export function invalidateSdkBuildInfo(appDir: string): void {
  const unsafe = () => new Error("Cannot safely invalidate the SDK incremental build info");
  if (!fs.lstatSync(appDir).isDirectory()) throw unsafe();
  let directory = fs.realpathSync.native(appDir);
  for (const part of ["node_modules", ".cache", "mf-types"]) {
    directory = path.join(directory, part);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw unsafe();
  }
  const file = path.join(directory, ".tsbuildinfo");
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1n) throw unsafe();
  if (before.size === 0n) return;

  const verify = (stat: fs.BigIntStats) => {
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size !== before.size ||
      stat.ctimeNs !== before.ctimeNs
    )
      throw unsafe();
  };
  // Opening without O_TRUNC lets us verify the handle before modifying it.
  // TypeScript treats empty build info as a cache miss. Unlike unlink(path),
  // truncating this handle cannot affect a replacement at the same path.
  const { O_RDWR, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDWR | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    verify(fs.fstatSync(fd, { bigint: true }));
    // TS 5 serializes the file list at the top level or under "program".
    // Leave unrelated files alone, even at this reserved cache location.
    const header = Buffer.alloc(128);
    const length = fs.readSync(fd, header, 0, header.length, 0);
    if (fs.realpathSync.native(file) !== file) throw unsafe();
    verify(fs.lstatSync(file, { bigint: true }));
    if (
      !/^\s*\{\s*(?:"program"\s*:\s*\{\s*)?"fileNames"\s*:\s*\[/.test(
        header.toString("utf8", 0, length),
      )
    )
      return;
    fs.ftruncateSync(fd, 0);
  } finally {
    fs.closeSync(fd);
  }
}
