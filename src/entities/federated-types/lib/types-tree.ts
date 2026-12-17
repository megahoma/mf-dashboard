import fs from "node:fs";
import path from "node:path";
import { pathIsInside } from "../../../shared/lib/paths.ts";

export function assertTreeInside(
  root: string,
  {
    rejectHardLinks = false,
    onFile,
  }: {
    rejectHardLinks?: boolean;
    onFile?: (file: string, size: number) => void;
  } = {},
): number {
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error("unzip: symlink types directory");
  const realRoot = fs.realpathSync.native(root);
  let files = 0;
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`unzip: symlink ${name}`);
      if (rejectHardLinks && stat.isFile() && stat.nlink > 1) throw new Error(`hard link ${name}`);
      if (!pathIsInside(realRoot, fs.realpathSync.native(full))) {
        throw new Error(`unzip: entry escapes ${name}`);
      }
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) {
        files++;
        onFile?.(full, stat.size);
      }
    }
  };
  walk(root);
  return files;
}

export function readTree(dir: string): { name: string; bytes: Uint8Array }[] {
  const files: { name: string; bytes: Uint8Array }[] = [];
  walkTreeFiles(dir, (name, full) => {
    files.push({ name, bytes: new Uint8Array(fs.readFileSync(full)) });
  });
  return files;
}

export function walkTreeFiles(
  dir: string,
  visit: (name: string, full: string, stat: fs.Stats) => void,
): void {
  walkTypesFiles(dir, (file) => fs.lstatSync(file), visit);
}

export function walkTypesFiles<T extends fs.Stats | fs.BigIntStats>(
  dir: string,
  statFile: (file: string) => T,
  visit: (name: string, full: string, stat: T) => void,
  visitDirectory?: (full: string, names: string[], stat?: T) => void,
  visitOther?: (directory: string, name: string) => void,
): void {
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink())
    throw new Error("unzip: symlink types directory");
  const walk = (current: string, prefix: string, directoryStat?: T) => {
    if (!fs.existsSync(current)) return;
    const names = fs.readdirSync(current);
    visitDirectory?.(current, names, directoryStat);
    for (const name of names) {
      const full = path.join(current, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = statFile(full);
      if (stat.isSymbolicLink()) throw new Error(`unzip: symlink ${relative}`);
      if (stat.isDirectory()) walk(full, relative, stat);
      else if (stat.isFile()) visit(relative, full, stat);
      else visitOther?.(current, name);
    }
  };
  walk(dir, "");
}
