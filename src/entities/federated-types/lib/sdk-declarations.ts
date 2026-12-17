import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { isConfinedRelativePath } from "../../../shared/lib/paths.ts";
import type { SdkDeclarationCheck, SdkDeclarationProject } from "../models/install.ts";

// Walk the parser's plain tree without bundling Babel's scope and transform machinery
// into the evidence worker. Type imports can be nested anywhere in a declaration.
function visitNodes(root: Node, visit: (node: Node) => void): void {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    visit(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child);
      } else if (value?.type) pending.push(value);
    }
  }
}

function declarationCandidates(file: string, directory: boolean): string[] {
  const index = path.posix.join(file, "index.d.ts");
  if (directory) return [index];
  if (/\.d\.[cm]?ts$/.test(file)) return [file];
  // Substitute runtime extensions first. The extension can also be part of a TS basename.
  const candidates = [file + ".d.ts", index];
  if (/\.[cm][jt]s$/.test(file)) candidates.unshift(file.replace(/\.([cm])[jt]s$/, ".d.$1ts"));
  else if (/\.[jt]sx?$/.test(file)) candidates.unshift(file.replace(/\.[jt]sx?$/, ".d.ts"));
  return candidates;
}

// A verified source path, a confirmed miss, or an inaccessible candidate.
type SourceMatch = string | false | undefined;

// Never pass a path through a symlink to the filesystem. Check each link
// destination from the beginning against the same directory boundaries.
function sourceMetadata(
  base: string,
  local: string,
  inspectFile: boolean,
  linked?: (target: string) => SourceMatch,
): SourceMatch {
  const parts = local.split(path.sep);
  const file = parts.pop()!;
  if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return;
  let directory = base;
  for (const [index, part] of parts.entries()) {
    if (part === "node_modules" || part === ".git") return;
    directory = path.join(directory, part);
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      if (!linked) return;
      const target = path.resolve(path.dirname(directory), readlinkSync(directory));
      return linked(path.join(target, ...parts.slice(index + 1), file));
    }
    if (!stat?.isDirectory()) return false;
  }
  const absolute = path.join(directory, file);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) return linked?.(path.resolve(directory, readlinkSync(absolute)));
  return inspectFile && stat?.isFile() === true && absolute;
}

// A pre-CLI input like shared/index.native.ts is evidence for ./shared.
// Strip only suffixes declared by that project, never arbitrary extensions.
function sdkModuleStems(project: SdkDeclarationProject) {
  const stems = new Set<string>();
  const suffixes = project.inputModuleSuffixes?.filter((s) => s && !/[\\/]/.test(s));
  for (const file of project.sources) {
    const stem = file.slice(0, file.lastIndexOf("."));
    stems.add(stem);
    for (const suffix of suffixes ?? []) {
      if (stem.endsWith(suffix)) stems.add(stem.slice(0, -suffix.length));
    }
  }
  return stems;
}

function sourceLookup(project: SdkDeclarationProject, folder: string, app?: string) {
  const { rootDir } = project;
  const sources = new Set(project.sources);
  const cli = project.hasCliOverrides === true;
  const stems = cli && sdkModuleStems(project);
  // An import of ./shared tries the file before ./shared/index. Restrict
  // probes to those two spellings of an authorized module.
  const knownModule = (stem: string, style?: string) =>
    (stems && (stems.has(stem) || stems.has(stem + "/index"))) ||
    (style !== undefined && (stem === style || stem === style + "/index"));
  const inspect = (target: string, style?: string, links = 0): SourceMatch => {
    if (!app) return;
    const local = path.relative(rootDir, target);
    if (!isConfinedRelativePath(local)) return;
    const relative = local.split(path.sep).join("/");
    if (/[\\:\0]/.test(relative)) return;
    if (sources.has(relative)) return target;
    const inApp = path.relative(app, target);
    if (isConfinedRelativePath(inApp)) {
      // Recheck relative and absolute aliases alike. Bound cycles and allow
      // a missing target to fall through to the next TypeScript candidate.
      if (links >= 16) return;
      return sourceMetadata(app, inApp, cli || !!style, (next) => inspect(next, style, links + 1));
    }
    if (!stems && !style) return false;
    // CLI overrides can introduce siblings of the SDK's original inputs.
    // Only a known module and a configured suffix authorize metadata checks.
    const stem = relative.endsWith(".d.ts")
      ? relative.slice(0, -".d.ts".length)
      : relative.slice(0, relative.lastIndexOf("."));
    const sibling =
      knownModule(stem, style) ||
      project.moduleSuffixes?.some(
        (suffix) =>
          suffix &&
          !suffix.includes("/") &&
          stem.endsWith(suffix) &&
          knownModule(stem.slice(0, -suffix.length), style),
      );
    if (!sibling) return;
    if (isConfinedRelativePath(path.relative(rootDir, app)))
      return sourceMetadata(rootDir, local, true);
  };
  const observed = new Map<string, SourceMatch>();
  return (issuer: string, request: string) => {
    // A stylesheet has no pre-CLI source of its own. Only an SDK input or
    // its verified variant may authorize a direct, same-directory stylesheet.
    // Keep this permission local to the import, including negative results.
    let style: string | undefined;
    if (app && /^\.\/[^/\\:\0?#]+\.(?:css|less|s[ac]ss|styl)$/i.test(request)) {
      const extensions = [...sourceExtensions(issuer, "ts"), ...sourceExtensions(issuer, "js")];
      for (const ext of extensions) {
        const name = issuer.replace(/\.d\.[cm]?ts$/, "." + ext);
        const relative = path.posix.relative(folder, name);
        const origin = sources.has(relative) ? path.resolve(rootDir, relative) : observed.get(name);
        if (!origin) continue;
        // Anchor to the verified input, not a new link encountered on the stylesheet.
        const directory = path.relative(rootDir, path.dirname(origin)).split(path.sep).join("/");
        style = path.posix.join(directory, request);
        break;
      }
    }
    const source = (name: string) => {
      const relative = path.posix.relative(folder, name);
      if (sources.has(relative)) return true;
      if (!app && !cli) return false;
      if (!style && /\.d\.[cm]?ts$/.test(name)) return false;
      if (!app || relative.startsWith("../") || /[\\:\0]/.test(relative)) return;
      let match = observed.get(name);
      if (style || !observed.has(name)) {
        match = inspect(path.resolve(rootDir, relative), style);
        if (!style) observed.set(name, match);
      }
      return match === undefined ? undefined : !!match;
    };
    return { source, style };
  };
}

function sourceExtensions(file: string, language: "ts" | "js", jsxFirst = false) {
  const kind = /\.d\.([cm])ts$/.exec(file)?.[1];
  if (kind) return [kind + language];
  return jsxFirst ? [language + "x", language] : [language, language + "x"];
}

// For the producer, preserve the original import extension and try every
// suffix of each extension in compiler order. A .jsx request only changes
// the first basename, not the literal model.jsx.ts or directory/index paths.
function sourceOutput(
  groups: string[][],
  lookup: (name: string) => boolean | undefined,
  project: SdkDeclarationProject,
  request: string,
) {
  const jsx = /\.[jt]sx$/.test(request);
  let unknown: string | undefined;
  const search = (group: string[], language: "ts" | "js") => {
    for (const extension of sourceExtensions(group[0], language, jsx && group === groups[0])) {
      for (const candidate of group) {
        const exists = lookup(candidate.replace(/\.d\.[cm]?ts$/, "." + extension));
        if (exists) return candidate;
        if (exists === undefined) unknown ??= candidate;
      }
    }
  };
  // Node10 retries the entire search (including directory/index) for JS.
  // Modern resolvers try JS before moving on to the next basename.
  for (const group of groups) {
    let required = search(group, "ts");
    if (!required && project.allowJs && !project.node10Resolution) required = search(group, "js");
    if (required) return { required, unknown };
  }
  if (project.allowJs && project.node10Resolution) {
    for (const group of groups) {
      const required = search(group, "js");
      if (required) return { required, unknown };
    }
  }
  return { required: undefined, unknown };
}

// Only apply resource conventions after trying the full specifier as a
// typed module. A plain .mdx might still be a CLI-only TypeScript input.
function ambientAsset(request: string, unknown: boolean): boolean {
  const [name, query] = request.split("#", 1)[0].split("?", 2);
  // Explicit resource loaders apply to arbitrary file types, including
  // JavaScript worker entry points. Match flags, never query values.
  if (
    query &&
    /(?:^|&)(?:url|raw|inline|no-inline|react|component|worker|sharedworker)(?:&|$)/.test(query)
  )
    return true;
  return (
    !unknown &&
    /\.(?:css|less|s[ac]ss|styl|svg|png|jpe?g|gif|webp|avif|ico|json|mdx?|woff2?|ttf|otf|eot|html?|vue|svelte|txt)$/i.test(
      name,
    )
  );
}

// Only the verified archive can satisfy a reference.
export function checkSdkDeclarations(
  root: string,
  declarations: ReadonlyMap<string, Uint8Array | undefined>,
  { entries, project, compiledTypesFolder = "" }: SdkDeclarationCheck,
  appDir?: string,
): void {
  if (project?.responseIssue)
    throw new Error("cannot verify SDK response file (" + project.responseIssue + ")");
  if (project?.emitIssue)
    throw new Error("cannot verify SDK declaration output (" + project.emitIssue + ")");
  const folder = compiledTypesFolder.replaceAll("\\", "/");
  const roots = new Map<string, string | undefined>();
  for (const { name, source } of entries) {
    const relative = project && source && path.relative(project.rootDir, source);
    const target =
      relative && isConfinedRelativePath(relative) && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(relative)
        ? path.posix.join(
            folder,
            relative
              .split(path.sep)
              .join("/")
              .replace(/\.([cm]?)[jt]sx?$/, ".d.$1ts"),
          )
        : undefined;
    roots.set(path.posix.normalize(name.replaceAll("\\", "/")), target);
  }
  const lookup = project && sourceLookup(project, folder, appDir);
  const suffixes = project?.moduleSuffixes;
  const pending = new Set(roots.keys());
  // Set iteration visits newly queued files once, including in cyclic export graphs.
  for (const file of pending) {
    if (!declarations.has(file)) throw new Error("missing declaration " + file);
    const entryTarget = roots.get(file);
    if (entryTarget && !declarations.has(entryTarget))
      throw new Error("missing declaration " + entryTarget + " exposed by " + file);
    const bytes = declarations.get(file) ?? readFileSync(path.join(root, file));
    const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    if (!entryTarget && !/['"]/.test(source)) continue;

    const follow = (specifier: string, referencePath = false) => {
      const request = specifier.replaceAll("\\", "/");
      if (!referencePath && !/^\.\.?(?:\/|$)/.test(request)) return;
      if (path.posix.isAbsolute(request) || /^[a-z]:/i.test(request))
        throw new Error("absolute declaration reference in " + file);
      const target = path.posix.join(path.posix.dirname(file), request);
      const names = declarationCandidates(target, /(?:^|\/)\.{0,2}$/.test(request));
      const groups = names.map((name) =>
        suffixes?.length && !referencePath
          ? suffixes.map((suffix) => name.replace(/\.d\.[cm]?ts$/, (ext) => suffix + ext))
          : [name],
      );
      const candidates = groups.flat();
      // A stale fallback in the ZIP must not hide a missing compiler output.
      // A TS module such as model.mdx.ts also takes priority over ambient assets.
      const inputs = lookup?.(file, request);
      const { required, unknown } =
        inputs && project
          ? sourceOutput(groups, inputs.source, project, request)
          : { required: undefined, unknown: undefined };
      const found = candidates.find((candidate) => declarations.has(candidate));
      if (required && required !== found) {
        if (!declarations.has(required))
          throw new Error("missing declaration " + required + " referenced by " + file);
        throw new Error("declaration " + found + " shadows " + required + " referenced by " + file);
      }
      // An inaccessible candidate is not proof of a match. Do not silently
      // fall through to a lower-priority output or choose between stale copies.
      if (found) {
        // A removed typed stylesheet can leave its declaration ahead of the
        // ambient module. Keep an actual sibling .d.ts shim valid.
        if (inputs?.style && !required && !unknown && !inputs.source(found))
          throw new Error("stale declaration " + found + " referenced by " + file);
        if (
          unknown &&
          (found !== unknown ||
            (!required && candidates.some((other) => other !== found && declarations.has(other))))
        )
          throw new Error("ambiguous declaration " + unknown + " referenced by " + file);
        pending.add(found);
        return found;
      }
      if (!referencePath && !roots.has(file) && ambientAsset(request, unknown !== undefined))
        return;
      throw new Error(
        "missing declaration " + (unknown ?? candidates[0]) + " referenced by " + file,
      );
    };

    const ast = parse(source, {
      sourceType: "module",
      plugins: [["typescript", { dts: true }], "deprecatedImportAssert", "decoratorAutoAccessors"],
      allowUndeclaredExports: true,
      attachComment: false,
    });
    for (const comment of ast.comments ?? []) {
      if ((comment.start ?? 0) >= (ast.program.body[0]?.start ?? source.length)) break;
      if (comment.type !== "CommentLine") continue;
      const reference = /^\/\s*<reference\s+[^>]*?\b(path|types)\s*=\s*["']([^"']+)["']/.exec(
        comment.value,
      );
      if (reference) follow(reference[2], reference[1] === "path");
    }
    let matchedEntry = false;
    visitNodes(ast.program, (node) => {
      switch (node.type) {
        case "ImportDeclaration":
          follow(node.source.value);
          break;
        case "ExportNamedDeclaration":
        case "ExportAllDeclaration":
          if (node.source) {
            const resolved = follow(node.source.value);
            if (entryTarget) {
              if (resolved !== entryTarget)
                throw new Error(
                  "stale declaration " + file + " expected export from " + entryTarget,
                );
              matchedEntry = true;
            }
          }
          break;
        case "TSImportType":
          follow(node.argument.value);
          break;
        case "TSExternalModuleReference":
          follow(node.expression.value);
          break;
        case "TSModuleDeclaration":
          if (node.id.type === "StringLiteral") follow(node.id.value);
          break;
      }
    });
    if (entryTarget && !matchedEntry)
      throw new Error("missing export from " + entryTarget + " in " + file);
  }
}
