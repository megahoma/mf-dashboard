import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ops = {
  file: fs.readFileSync,
  stat: fs.statSync,
  statOptional: fs.statSync,
  lstat: fs.lstatSync,
  exists: fs.existsSync,
  list: fs.readdirSync,
  entries: fs.readdirSync,
  realpath: fs.realpathSync,
  native: fs.realpathSync.native,
  link: fs.readlinkSync,
} as const;

type Operation = keyof typeof ops;
export type CompilerRead = [operation: Operation, file: string, value: string];
export const MAX_COMPILER_TRACE_BYTES = 192 * 1024;
export const COMPILER_TRACE_ENV = "MF_DASHBOARD_COMPILER_TRACE";
export const compilerTracePreload =
  typeof __dirname === "string"
    ? pathToFileURL(path.join(__dirname, "compiler-discovery.js")).href
    : import.meta.url;

export function sourceMapSupportReads(compiler: string, cwd: string): CompilerRead[] | undefined {
  if (!/^development$/i.test(process.env.NODE_ENV ?? "")) return [];
  try {
    const search = createRequire(ops.native(compiler)).resolve.paths("source-map-support");
    if (!search) return;
    // The compiler starts with the current HOME even if the worker has updated it since startup.
    const home = homedir();
    const directories = new Set([
      ...search,
      path.resolve(cwd, home, ".node_modules"),
      path.resolve(cwd, home, ".node_libraries"),
    ]);
    // Node's internal lookup can cache misses, so record the actual filesystem candidates.
    return [...directories].flatMap((directory) =>
      ["", ".js", ".json", ".node"].map((extension): CompilerRead => [
        "exists",
        path.join(directory, `source-map-support${extension}`),
        "false",
      ]),
    );
  } catch {
    // Without the compiler's lookup paths, run both probes.
    return;
  }
}

export function isCompilerTrace(value: unknown): value is CompilerRead[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (read: unknown) =>
        Array.isArray(read) &&
        read.length === 3 &&
        typeof read[0] === "string" &&
        Object.hasOwn(ops, read[0]) &&
        typeof read[1] === "string" &&
        path.isAbsolute(read[1]) &&
        typeof read[2] === "string",
    )
  );
}

function valueOf(result: unknown): string {
  if (result === undefined) return "";
  if (Buffer.isBuffer(result)) return createHash("sha256").update(result).digest("hex");
  if (typeof result === "string" || typeof result === "boolean") return JSON.stringify(result);
  if (Array.isArray(result)) {
    return JSON.stringify(
      (result as (string | fs.Dirent)[]).map((entry) =>
        typeof entry === "string"
          ? entry
          : [entry.name, entry.isFile(), entry.isDirectory(), entry.isSymbolicLink()],
      ),
    );
  }
  const stat = result as fs.Stats;
  return JSON.stringify([
    stat.mode,
    stat.dev,
    stat.ino,
    ...(stat.isDirectory() ? [] : [stat.size, stat.mtimeMs, stat.ctimeMs]),
  ]);
}

function readValue(operation: Operation, file: string): unknown {
  if (operation === "file") {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("Compiler input is not a regular file");
      return ops.file(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  if (operation === "entries") return ops.entries(file, { withFileTypes: true });
  if (operation === "statOptional") return ops.statOptional(file, { throwIfNoEntry: false });
  return ops[operation](file);
}

export function compilerReadsUnchanged(reads: readonly CompilerRead[]): boolean {
  return reads.every(([operation, file, before]) => {
    try {
      return valueOf(readValue(operation, file)) === before;
    } catch (error) {
      return error instanceof Error && "code" in error && `!${error.code}` === before;
    }
  });
}

export function mergeCompilerReads(traces: Iterable<CompilerRead[]>): CompilerRead[] | undefined {
  const reads = new Map<string, CompilerRead>();
  for (const trace of traces) {
    for (const read of trace) {
      const [operation, file, value] = read;
      const key = `${operation}\0${file}`;
      const previous = reads.get(key);
      if (previous && previous[2] !== value) return;
      reads.set(key, read);
    }
  }
  return [...reads.values()];
}

function observeCompilerReads(output: string, project: string) {
  const seen = new Map<string, CompilerRead>();
  let valid = true;
  let bytes = 0;
  function observe<Args extends unknown[], Result>(
    operation: Operation,
    read: (...args: Args) => Result,
    supported: (options: unknown) => boolean = (options) => options === undefined,
  ) {
    return (...args: Args): Result => {
      const [input, options] = args;
      const file =
        typeof input === "string"
          ? path.resolve(input)
          : input instanceof URL && input.protocol === "file:"
            ? fileURLToPath(input)
            : undefined;
      valid &&= file !== undefined && supported(options);
      function record(value: string) {
        if (!valid || !file || file === project) return;
        const key = `${operation}\0${file}`;
        const previous = seen.get(key);
        if (previous) {
          valid &&= previous[2] === value;
          return;
        }
        const entry: CompilerRead = [operation, file, value];
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        valid &&= bytes <= MAX_COMPILER_TRACE_BYTES;
        if (valid) seen.set(key, entry);
      }
      let result: Result;
      try {
        result = read(...args);
      } catch (error) {
        if (error instanceof Error && "code" in error && typeof error.code === "string")
          record(`!${error.code}`);
        else valid = false;
        throw error;
      }
      if (valid && file && file !== project) {
        // A temporary config in a directory listing would make the next run incomparable.
        if ((operation === "list" || operation === "entries") && file === path.dirname(project))
          valid = false;
        else
          record(
            valueOf(
              operation === "file" && typeof result === "string" ? Buffer.from(result) : result,
            ),
          );
      }
      return result;
    };
  }
  // The stock JS compiler uses synchronous filesystem calls for resolution.
  fs.readFileSync = observe(
    "file",
    ops.file,
    (options) => options === undefined || options === "utf8",
  ) as typeof fs.readFileSync;
  const stat = observe("stat", (file: fs.PathLike) => ops.stat(file));
  const statOptional = observe("statOptional", (file: fs.PathLike) =>
    ops.statOptional(file, { throwIfNoEntry: false }),
  );
  fs.statSync = ((file, options) => {
    if (options === undefined) return stat(file);
    if (options && options.throwIfNoEntry === false && Object.keys(options).length === 1)
      return statOptional(file);
    valid = false;
    return Reflect.apply(ops.stat, fs, [file, options]);
  }) as typeof fs.statSync;
  fs.lstatSync = observe("lstat", ops.lstat) as typeof fs.lstatSync;
  fs.existsSync = observe("exists", ops.exists);
  const list = observe("list", (file: fs.PathLike) => ops.list(file));
  const entries = observe("entries", (file: fs.PathLike) =>
    ops.entries(file, { withFileTypes: true }),
  );
  fs.readdirSync = ((file, options) => {
    if (options === undefined) return list(file);
    if (
      options &&
      typeof options === "object" &&
      options.withFileTypes === true &&
      Object.keys(options).length === 1
    )
      return entries(file);
    valid = false;
    return Reflect.apply(ops.list, fs, [file, options]);
  }) as typeof fs.readdirSync;
  fs.realpathSync = Object.assign(
    observe(
      "realpath",
      ops.realpath,
      (options) =>
        options === undefined ||
        (options !== null &&
          typeof options === "object" &&
          Reflect.ownKeys(options).every(
            (key) => typeof key === "symbol" && key.description === "realpathCacheKey",
          )),
    ),
    { native: observe("native", ops.native) as typeof fs.realpathSync.native },
  ) as typeof fs.realpathSync;
  fs.readlinkSync = observe("link", ops.link) as typeof fs.readlinkSync;
  syncBuiltinESMExports();
  process.once("exit", () => {
    if (!valid || !seen.size) return;
    try {
      fs.writeFileSync(output, JSON.stringify([...seen.values()]), { flag: "wx" });
    } catch {
      // Discovery can still complete when its optional trace cannot be saved.
    }
  });
}

const output = process.env[COMPILER_TRACE_ENV];
const projectIndex = process.argv.indexOf("--project");
const project = projectIndex < 0 ? undefined : process.argv[projectIndex + 1];
if (output && project && path.isAbsolute(project)) observeCompilerReads(output, project);
