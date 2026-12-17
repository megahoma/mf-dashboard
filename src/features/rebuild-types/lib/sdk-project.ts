import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { parseTsconfig } from "get-tsconfig";
import { parse as parseJsonc } from "jsonc-parser";
import type { SdkDeclarationProject } from "../../../entities/federated-types/models/install.ts";
import { isConfinedRelativePath } from "../../../shared/lib/paths.ts";
import { isRecord } from "../../../shared/lib/record.ts";

export function decodeProject(bytes: Buffer): string {
  // Match TypeScript's BOM detection without loading the project's compiler.
  const bom = bytes.length >= 2 ? bytes.readUInt16BE() : 0;
  const encoding = bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

// get-tsconfig normally decodes every extended config as UTF-8. Use the same
// per-parse cache keys as source-config.ts to preserve UTF-16 inheritance too.
class ProjectCache extends Map<string, string> {
  readonly explicit = new Set<string>();

  override get(key: string) {
    if (!this.has(key) && key.startsWith("readFileSync:") && key.endsWith(":utf8")) {
      const file = key.slice("readFileSync:".length, -":utf8".length);
      const text = decodeProject(readFileSync(file));
      this.set(key, text);
      // get-tsconfig infers module, moduleResolution and allowJs before
      // the CLI is applied. Retain only settings declared in the chain.
      const config: unknown = parseJsonc(text, [], { allowTrailingComma: true });
      if (isRecord(config) && isRecord(config.compilerOptions))
        for (const option of Object.keys(config.compilerOptions)) this.explicit.add(option);
    }
    return super.get(key);
  }
}

// A value such as --tsBuildInfoFile @state is a filename, not a response file.
const takesValue =
  /^--?(?:tsBuildInfoFile|baseUrl|jsxImportSource|jsxFactory|jsxFragmentFactory|sourceRoot|mapRoot|generateTrace|generateCpuProfile|locale|project|p|out|charset|reactNamespace|ignoreDeprecations)$/i;
const takesList = /^--?(?:types|typeRoots|lib|customConditions)$/i;
const suffixList = /^--?moduleSuffixes$/i;
const resolutionFlag = /^--?(?:allowJs|checkJs)$/i;
const resolutionValue = /^--?(?:moduleResolution|module|m|target|t|jsx)$/i;
const emitPath = /^--?(?:rootDir|declarationDir|outDir|outFile)$/i;
const emitFlag =
  /^--?(?:noEmit|listFilesOnly|showConfig|help|h|\?|version|v|init|all|declaration|d|composite)$/i;

export function isSdkDeclarationOption(token: string): boolean {
  return (
    emitPath.test(token) ||
    emitFlag.test(token) ||
    suffixList.test(token) ||
    resolutionFlag.test(token) ||
    resolutionValue.test(token)
  );
}

// Observe resolution and emit overrides on the SDK's real invocation. Response files
// are expanded in argument order relative to the compiler cwd, even when nested.
// Never pass expanded arguments to the compiler, the evidence worker or the log.
function commandOptions(args: readonly string[], cwd: string) {
  // An explicit CLI null clears the setting inherited from the project.
  const overrides: {
    moduleSuffixes?: string[];
    allowJs?: boolean | null;
    checkJs?: boolean | null;
    moduleResolution?: string | null;
    module?: string | null;
    target?: string | null;
    jsx?: string | null;
  } = {};
  const paths: Record<string, string | null> = {};
  const flags: Record<string, boolean | null> = {};
  let remaining = 1024 * 1024;
  const active = new Set<string>();
  const visit = (tokens: readonly string[]): SdkDeclarationProject["responseIssue"] => {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (takesList.test(token) || suffixList.test(token)) {
        // TypeScript leaves a following flag in place for an empty list.
        const next = tokens[i + 1]?.trim();
        const value = next?.startsWith("-") ? undefined : next;
        if (value !== undefined) i++;
        if (suffixList.test(token))
          overrides.moduleSuffixes = !value ? [] : value === "null" ? [""] : value.split(",");
      } else if (emitPath.test(token)) {
        const key = token.replace(/^--?/, "").toLowerCase();
        const value = tokens[++i];
        paths[key] = value === "null" ? null : path.resolve(cwd, value.replaceAll("\\", "/"));
      } else if (resolutionFlag.test(token) || emitFlag.test(token)) {
        const next = tokens[i + 1];
        const value = next === "null" ? null : next !== "false";
        if (next === "true" || next === "false" || next === "null") i++;
        if (/allowJs$/i.test(token)) overrides.allowJs = value;
        else if (/checkJs$/i.test(token)) overrides.checkJs = value;
        else {
          let key = token.replace(/^--?/, "").toLowerCase();
          if (key === "?" || key === "h") key = "help";
          if (key === "v") key = "version";
          if (key === "d") key = "declaration";
          flags[key] = value;
        }
      } else if (resolutionValue.test(token)) {
        const next = tokens[++i];
        const value = next === "null" ? null : next;
        if (/moduleResolution$/i.test(token)) overrides.moduleResolution = value;
        else if (/^--?(module|m)$/i.test(token)) overrides.module = value;
        else if (/jsx$/i.test(token)) overrides.jsx = value;
        else overrides.target = value;
      } else if (takesValue.test(token)) {
        i++;
      } else if (token.startsWith("@")) {
        if (active.size >= 16) return "depth-limit";
        const file = realpathSync.native(path.resolve(cwd, token.slice(1)));
        if (active.has(file)) return "cycle";
        const fd = openSync(
          file,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
        let text: string;
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile()) return "read-failed";
          if (stat.size > remaining) return "size-limit";
          remaining -= stat.size;
          // Keep the read bounded even if the file grows after fstat.
          const bytes = Buffer.alloc(stat.size);
          if (readSync(fd, bytes) !== bytes.length || fstatSync(fd).size !== bytes.length)
            return "read-failed";
          text = decodeProject(bytes);
        } finally {
          closeSync(fd);
        }
        // TypeScript response files use double quotes and ASCII whitespace.
        const nested = Array.from(text.matchAll(/"([^"]*)"|[!-\uffff]+/g), (m) => m[1] ?? m[0]);
        active.add(file);
        const issue = visit(nested);
        if (issue) return issue;
        active.delete(file);
      }
    }
  };
  let responseIssue: SdkDeclarationProject["responseIssue"];
  try {
    responseIssue = visit(args);
  } catch {
    responseIssue = "read-failed";
  }
  // The SDK still runs unchanged. Never use a partial argument list as ZIP evidence.
  return { overrides, responseIssue, paths, flags };
}

// A successful process can leave every SDK declaration untouched. Compare
// lexical paths only: CLI output directories never authorize filesystem reads.
function emitIssue(
  { flags, paths }: ReturnType<typeof commandOptions>,
  options: Record<string, unknown>,
  base: string,
  root: string,
  sources: readonly string[],
): SdkDeclarationProject["emitIssue"] {
  const {
    composite = options.composite,
    declaration = options.declaration ?? true,
    noemit = options.noEmit,
    ...skip
  } = flags;
  if (noemit || Object.values(skip).some(Boolean) || !(declaration ?? composite)) return "no-emit";
  const { outfile = options.outFile } = paths;
  if (outfile) return "out-file";
  if (paths.rootdir === null) {
    // Clearing rootDir makes TS 5 use the common source directory, or the
    // temporary project's directory for a composite build.
    const first = sources[0]?.split("/")[0];
    if (composite ? base !== root : sources.every((file) => file.startsWith(first + "/")))
      return "root-dir";
  } else if (paths.rootdir !== undefined && paths.rootdir !== root) return "root-dir";

  const configured = (dir: unknown) =>
    typeof dir === "string" ? path.resolve(base, dir) : undefined;
  const outDir = configured(options.outDir);
  const declarationDir = configured(options.declarationDir);
  const { outdir = outDir, declarationdir = declarationDir } = paths;
  // --outDir alone cannot redirect a project with an explicit declarationDir.
  if ((declarationdir ?? outdir) !== (declarationDir ?? outDir)) return "declaration-dir";
}

// TS 5 defaults CommonJS to Node10, which searches all TS paths before any JS.
function usesNode10(resolution: unknown, moduleKind: unknown, target: unknown): boolean {
  if (resolution != null) return resolution === 2 || /^node(?:10)?$/i.test(String(resolution));
  if (moduleKind != null) return moduleKind === 1 || /^commonjs$/i.test(String(moduleKind));
  return target == null || target === 1 || /^es[35]$/i.test(String(target));
}

// The SDK writes the actual rootDir and compiler inputs to a temporary project,
// then removes it after emit. Keep source extensions to distinguish e.g. a
// .ts input from a lower-priority .native.tsx that also emits declarations.
export function sdkDeclarationProject(
  file: string,
  args: readonly string[] = [],
  cwd = process.cwd(),
): SdkDeclarationProject | undefined {
  try {
    if (!lstatSync(file).isFile()) return;
    const config: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(config) || !isRecord(config.compilerOptions) || !Array.isArray(config.files))
      return;
    const { rootDir } = config.compilerOptions;
    if (typeof rootDir !== "string") return;
    const base = path.dirname(path.resolve(file));
    const root = path.resolve(base, rootDir);
    const sources: string[] = [];
    for (const source of config.files) {
      if (typeof source !== "string" || /\.d\.[cm]?ts$/.test(source)) continue;
      const relative = path.relative(root, path.resolve(base, source));
      if (!isConfinedRelativePath(relative) || !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(relative)) continue;
      sources.push(relative.split(path.sep).join("/"));
    }

    // The SDK extends the original tsconfig. Resolve inheritance without loading
    // the workspace compiler, ts-patch or any project transformers.
    const command = commandOptions(args, cwd);
    const { overrides, responseIssue } = command;
    let options: Record<string, unknown> = config.compilerOptions;
    if (typeof config.extends === "string") {
      try {
        const cache = new ProjectCache();
        const inherited = parseTsconfig(path.resolve(base, config.extends), cache);
        const declared = Object.entries(inherited.compilerOptions ?? {}).filter(([key]) =>
          cache.explicit.has(key),
        );
        options = { ...Object.fromEntries(declared), ...options };
      } catch {
        // Keep the observed file list even if the SDK uses an unfamiliar config.
      }
    }
    const resolution = { ...options, ...overrides };
    const { allowJs, checkJs } = resolution;
    const inputModuleSuffixes =
      Array.isArray(options.moduleSuffixes) &&
      options.moduleSuffixes.every((s) => typeof s === "string")
        ? options.moduleSuffixes
        : undefined;
    // Repeating a project setting cannot introduce new compiler inputs.
    const hasCliOverrides = Object.entries(overrides).some(([key, value]) => {
      const original = options[key];
      if (typeof value === "string" && typeof original === "string")
        return value.toLowerCase() !== original.toLowerCase();
      if (Array.isArray(value)) return JSON.stringify(value) !== JSON.stringify(original);
      return value !== original;
    });
    return {
      rootDir: root,
      sources,
      inputModuleSuffixes,
      moduleSuffixes: overrides.moduleSuffixes ?? inputModuleSuffixes,
      hasCliOverrides,
      allowJs: (allowJs ?? checkJs) === true,
      node10Resolution: usesNode10(
        resolution.moduleResolution,
        resolution.module,
        resolution.target,
      ),
      responseIssue,
      emitIssue: responseIssue ? undefined : emitIssue(command, options, base, root, sources),
    };
  } catch {
    // Leave unknown SDK projects to the original compiler and ZIP checks.
    return;
  }
}
