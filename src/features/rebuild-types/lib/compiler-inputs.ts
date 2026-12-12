import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { access, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { resolveTypesPath } from "../../../entities/federated-types/lib/destination.ts";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import { isRecord } from "../../../shared/lib/record.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import {
  TSPC_API_ENV,
  tspcApiProbeFailure,
  type CompilerInputs,
  type CompilerOutput,
  type CompilerRemoteOptions,
  type SdkBuildInfoBypass,
  type TspcApiDecision,
  type TspcApiProcessFailure,
} from "../models/compiler-inputs.ts";
import {
  GENERATION_REGISTRY_ENV,
  type CompilerMeasurements,
  type MeasureGenerationPhase,
} from "../models/generate.ts";
import { isZipEmitFailure, zipEmitReason, type ZipEmitFailure } from "../models/tspc-zip-emit.ts";
import { compilerProgramProbe } from "./compiler-program-probe.ts";
import type { stageTypesOutput } from "./generated-zip.ts";
import { decodeProject, isSdkDeclarationOption } from "./sdk-project.ts";
import { prepareTsPatchCache, type TsPatchCache } from "./ts-patch-cache.ts";
import { tspcOutputFingerprint, verifyTspcDeclarations } from "./tspc-zip-cache.ts";

const run = promisify(execFile);

export function tspcApiProcessFailure(error: unknown): TspcApiProcessFailure | undefined {
  if (!isRecord(error)) return;
  const { code, killed } = error;
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { kind: "output-limit" };
  // Neither child process takes an abort signal. execFile kills it on timeout or output limit.
  if (killed === true) return { kind: "timeout" };
  if (typeof code === "number" && Number.isSafeInteger(code))
    return { kind: "exit-code", exitCode: code };
}

class InvalidZipEmitReply extends Error {}

export function tspcZipEmitFailure(error: unknown): ZipEmitFailure {
  if (error instanceof InvalidZipEmitReply) return { reason: "invalid-reply" };
  const failure = tspcApiProcessFailure(error);
  if (!failure) {
    if (isRecord(error) && error.signal) {
      const signal = { reason: "signal", signal: error.signal };
      return isZipEmitFailure(signal) ? signal : { reason: "signal" };
    }
    const setup = { reason: "setup", ioCode: isRecord(error) ? error.code : undefined };
    return isZipEmitFailure(setup) ? setup : { reason: "setup" };
  }
  if (failure.kind !== "exit-code") return { reason: failure.kind };
  const { exitCode } = failure;
  const reason = zipEmitReason(exitCode);
  // execFile errors can contain source, command arguments and paths. Only accept
  // bounded, structured probe metadata. Never use a diagnostic as proof of success.
  const stdout = isRecord(error) ? error.stdout : undefined;
  if (reason && typeof stdout === "string") {
    const reply = /(?:^|\n)zip-emit (\{[^\n]{1,256}\})\n$/.exec(stdout);
    if (reply) {
      try {
        const detail: unknown = JSON.parse(reply[1]);
        if (
          isZipEmitFailure(detail) &&
          detail.reason === reason &&
          detail.checkedFiles !== undefined &&
          detail.exitCode === undefined &&
          detail.signal === undefined
        )
          return { ...detail, exitCode };
      } catch {
        // A loader or plugin can exit with the same code as the probe.
      }
    }
  }
  return { reason: "exit-code", exitCode };
}

type SdkTsConfig = {
  extends?: string;
  files?: readonly string[];
  compilerOptions?: {
    rootDir?: string;
    outDir?: string;
    declarationDir?: string;
    tsBuildInfoFile?: string | null;
    outFile?: string;
    incremental?: boolean;
    composite?: boolean;
    declarationMap?: boolean;
    generateTrace?: string;
    plugins?: unknown;
  };
};

type TypeScriptConfigApi = {
  version?: string;
  sys: { getCurrentDirectory(): string };
  getParsedCommandLineOfConfigFile?(
    file: string,
    options: undefined,
    host: TypeScriptConfigApi["sys"] & { onUnRecoverableConfigFileDiagnostic(): void },
  ):
    | { options: NonNullable<SdkTsConfig["compilerOptions"]>; errors: readonly unknown[] }
    | undefined;
};

const pathTransformer = "typescript-transform-paths";
const checkedDtsVersions = new Set(["2.9.0", "2.9.1"]);
// The SDK computes these after reading the source project. Feeding its computed outDir back
// into source discovery can change the next output directory or the list of included files.
const sdkEmitOverrides = new Set([
  "rootDir",
  "outDir",
  "declarationDir",
  "declaration",
  "emitDeclarationOnly",
  "noEmit",
]);

type PackageManifest = {
  name?: string;
  version?: string;
  bin?: string | string[] | Record<string, string>;
  directories?: { bin?: string };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  tsp?: unknown;
};

async function packageManifest(file: string): Promise<PackageManifest> {
  return JSON.parse(await readFile(file, "utf8")) as PackageManifest;
}

async function knownDtsSdk(mfRequire: NodeJS.Require): Promise<boolean> {
  const { version } = await packageManifest(
    mfRequire.resolve("@module-federation/dts-plugin/package.json"),
  );
  return version !== undefined && checkedDtsVersions.has(version);
}

function sdkUsesCompilerDirectory(remote: CompilerRemoteOptions, cwd: string): boolean {
  if (!isRecord(remote.moduleFederationConfig)) return false;
  const { dts } = remote.moduleFederationConfig;
  if (dts != null && typeof dts !== "boolean" && !isRecord(dts)) return false;
  const context = (isRecord(dts) ? dts.cwd : undefined) ?? remote.context;
  return sdkUsesDirectory(context, cwd);
}

function sdkUsesDirectory(context: unknown, directory: string): boolean {
  if (typeof context !== "string" || !context) return false;
  const resolved = path.resolve(directory);
  if (path.resolve(context) !== resolved) return false;
  if (context === resolved && directory === resolved) return true;
  try {
    // The SDK resolves output paths lexically, but its child follows symlinks before "..".
    const real = realpathSync.native(resolved);
    return (
      (context === resolved || realpathSync.native(context) === real) &&
      (directory === resolved || realpathSync.native(directory) === real)
    );
  } catch {
    return false;
  }
}

function compilerContext(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions,
  appDir: string,
  configuredCwd: string | undefined,
) {
  const dtsEntry = mfRequire.resolve("@module-federation/dts-plugin");
  const sdkRequire = createRequire(dtsEntry);
  const { TEMP_DIR } = sdkRequire("@module-federation/sdk") as { TEMP_DIR: string };
  const cwd = path.resolve(appDir, configuredCwd ?? remote.context ?? appDir);
  // Relative compiler options resolve from the same directory as the SDK's temporary config.
  const directory = path.join(cwd, "node_modules", TEMP_DIR);
  const appRequire = createRequire(path.join(cwd, "package.json"));
  return { dtsEntry, sdkRequire, cwd, directory, appRequire };
}

type ParallelCompilerContext = ReturnType<typeof compilerContext> & {
  typeScriptVersion: string;
  patchLauncher?: Awaited<ReturnType<typeof tsPatchLauncher>>;
};

export function parallelOutputError(
  check: string,
  cause?: unknown,
  npxReply?: { npxReplyLines: number; npxEndLine: number },
) {
  const { code, killed } = isRecord(cause) ? cause : {};
  return new DiagnosticError(
    "Type generation needs exclusive access",
    {
      stage: "generation",
      reason: "parallel-output",
      parallelCheck: killed === true ? `${check}-timeout` : check,
      exitCode: typeof code === "number" ? code : undefined,
      errorCode: typeof code === "string" ? code : undefined,
      ...npxReply,
    },
    { cause },
  );
}

async function hasPersistentTsPatch(appRequire: NodeJS.Require, compilerPackage: string) {
  const lib = path.join(path.dirname(compilerPackage), "lib");
  const files = [
    appRequire.resolve("typescript"),
    ...["tsc.js", "_tsc.js"]
      .map((name) => path.join(lib, name))
      .filter((file) => lstatSync(file, { throwIfNoEntry: false })),
  ];
  // ts-patch puts a marker in the header of each patched module, including the tsc shim target.
  const header = Buffer.alloc(1024);
  for (const file of files) {
    const handle = await open(file, "r");
    try {
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (header.subarray(0, bytesRead).includes("/// tsp-module:")) return true;
    } finally {
      await handle.close();
    }
  }
  return false;
}

export async function parallelCompilerContext(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
  configuredCwd: string | undefined,
): Promise<ParallelCompilerContext> {
  if (!remote) throw parallelOutputError("missing-sdk-remote");
  let check = "sdk-compiler-context";
  try {
    const context = compilerContext(mfRequire, remote, appDir, configuredCwd);
    if (!sdkUsesCompilerDirectory(remote, context.cwd))
      throw parallelOutputError("sdk-compiler-cwd-mismatch");
    check = "sdk-temp-directory";
    resolveTypesPath(appDir, context.directory);
    check = "typescript-package";
    const compilerPackage = context.appRequire.resolve("typescript/package.json");
    const { version } = await packageManifest(compilerPackage);
    // The SDK can write a temporary project while reading a TypeScript 7 configuration.
    const tspc = usesTsPatch(remote);
    if (!version || !(tspc ? /^5\./ : /^[1-6]\./).test(version))
      throw parallelOutputError("unsupported-typescript-version");
    check = "ts-patch-launcher";
    const patchLauncher = tspc ? await tsPatchLauncher(context.appRequire) : undefined;
    if (tspc) {
      if (!patchLauncher) throw parallelOutputError(check);
      check = "ts-patch-typescript-mismatch";
      const library = context.appRequire.resolve("typescript");
      const liveModule = path.join(
        path.dirname(patchLauncher.manifest),
        "module/get-live-module.js",
      );
      // A hoisted tspc can load a different TypeScript installation from the SDK.
      for (const entry of [patchLauncher.compiler, liveModule]) {
        const from = createRequire(entry);
        if (
          from.resolve("typescript/package.json") !== compilerPackage ||
          from.resolve("typescript") !== library
        )
          throw parallelOutputError(check);
      }
    }
    // SDK discovery and the tsc cache probe can create programs before we see their plugins.
    check = "persistent-patch-check";
    if (await hasPersistentTsPatch(context.appRequire, compilerPackage))
      throw parallelOutputError("persistent-ts-patch");
    return { ...context, typeScriptVersion: version, patchLauncher };
  } catch (cause) {
    if (cause instanceof DiagnosticError && cause.details.reason === "parallel-output") throw cause;
    throw parallelOutputError(check, cause);
  }
}

function declaresTspc({ name, bin, directories }: PackageManifest): boolean {
  if (directories?.bin) return true;
  const names =
    typeof bin === "string" ? [name ?? ""] : Array.isArray(bin) ? bin : Object.keys(bin ?? {});
  return names.some((entry) => path.posix.basename(entry.replaceAll("\\", "/")) === "tspc");
}

function changesNodeRuntime(options = ""): boolean {
  return options
    .split(/\s+/)
    .some((option) => option && !/^--disable-warning=[\w-]+$/.test(option));
}

async function tsPatchLauncher(appRequire: NodeJS.Require) {
  if (
    process.platform === "win32" ||
    process.env.TSP_COMPILER_TS_PATH ||
    changesNodeRuntime(process.env.NODE_OPTIONS) ||
    process.env.NODE_PATH ||
    process.env.npm_config_user_agent?.split("/", 1)[0] === "yarn"
  )
    return;
  const manifest = appRequire.resolve("ts-patch/package.json");
  const folder = path.dirname(manifest);
  const { name, version, bin } = await packageManifest(manifest);
  if (
    name !== "ts-patch" ||
    !version?.startsWith("3.") ||
    !bin ||
    typeof bin === "string" ||
    Array.isArray(bin) ||
    !bin.tspc
  )
    return;
  const compiler = realpathSync.native(path.resolve(folder, bin.tspc));
  await access(compiler, constants.X_OK);
  if (!(await readFile(compiler, "utf8")).startsWith("#!/usr/bin/env node\n")) return;
  return { manifest, compiler, version };
}

async function resolveTsPatch(
  cwd: string,
  patchLauncher: Awaited<ReturnType<typeof tsPatchLauncher>>,
  parallel: boolean,
  measure: MeasureGenerationPhase,
) {
  if (!patchLauncher) throw parallelOutputError("ts-patch-launcher");
  const { manifest, compiler, version } = patchLauncher;
  // npm exec may select a project bin before checking its node_modules launchers.
  const cwdReal = realpathSync.native(cwd);
  const inspected = new Set<string>();
  const localBins = new Map<string, string>();
  for (let directory = cwdReal; ; directory = path.dirname(directory)) {
    const project = path.join(directory, "package.json");
    if (lstatSync(project, { throwIfNoEntry: false })) {
      if (declaresTspc(await packageManifest(project)))
        throw parallelOutputError("project-declares-tspc");
      inspected.add(project);
    }
    const launcher = path.join(directory, "node_modules", ".bin", "tspc");
    if (lstatSync(launcher, { throwIfNoEntry: false })) {
      if (realpathSync.native(launcher) !== compiler)
        throw parallelOutputError("local-tspc-launcher-mismatch");
      localBins.set(directory, realpathSync.native(path.dirname(launcher)));
    }
    if (path.dirname(directory) === directory) break;
  }
  const npmOptions = { cwd, encoding: "utf8" as const, timeout: 10_000, maxBuffer: 16 * 1024 };
  let shellPrefix: string | undefined;
  if (parallel) {
    // Both the probe and the SDK compiler can run through npm's configured shell.
    const configArgs = ["--loglevel=error", "config", "get", "script-shell"];
    let shell: string;
    try {
      ({ stdout: shell } = await measure(
        "inputRuntimeMs",
        () => run("npm", configArgs, npmOptions),
        "npm-script-shell",
      ));
    } catch (error) {
      if (
        !isRecord(error) ||
        typeof error.stderr !== "string" ||
        !/\bENOWORKSPACES\b/.test(error.stderr)
      )
        throw parallelOutputError("npm-script-shell-failed", error);
      // npm config rejects workspace packages. npm exec still uses the workspace root's .npmrc.
      const { stdout } = await measure(
        "inputRuntimeMs",
        () => run("npm", ["prefix"], npmOptions),
        "npm-prefix",
      ).catch((cause) => {
        throw parallelOutputError("npm-prefix-failed", cause);
      });
      const prefix = stdout.trimEnd();
      if (!path.isAbsolute(prefix)) throw parallelOutputError("npm-prefix-not-absolute");
      shellPrefix = realpathSync.native(prefix);
      if (shellPrefix === cwdReal || !pathIsInside(shellPrefix, cwdReal))
        throw parallelOutputError("npm-workspace-root-unverified");
      // Only the config query is workspace-neutral. The npx probe keeps the real selection.
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_workspace"),
      );
      ({ stdout: shell } = await measure(
        "inputRuntimeMs",
        () =>
          run("npm", [...configArgs, "--workspaces=false"], {
            ...npmOptions,
            cwd: shellPrefix,
            env,
          }),
        "npm-root-script-shell",
      ).catch((cause) => {
        throw parallelOutputError("npm-root-script-shell-failed", cause);
      }));
    }
    if (shell.trim() !== "null") throw parallelOutputError("npm-custom-script-shell");
  }
  // Ask npm to resolve its script PATH without executing tspc or installing a package.
  const { stdout } = await measure(
    "inputRuntimeMs",
    () =>
      run(
        "npx",
        [
          "--offline",
          "--no",
          "--silent",
          "--logs-max=0",
          ...(parallel ? ["--script-shell=/bin/sh"] : []),
          "--call",
          'pwd -P && command -v tspc && command -v node && printf "%s\\n" "$npm_config_local_prefix" "$npm_package_json" "$NODE_OPTIONS" "$npm_config_global" "$npm_config_location" end',
        ],
        npmOptions,
      ),
    "npx-path",
  ).catch((cause) => {
    throw parallelOutputError("npx-path-failed", cause);
  });
  const output = stdout.trimEnd();
  const reply = output ? output.split(/\r?\n/) : [];
  const [runPath, launcher, node, prefix, npmManifest, nodeOptions, npmGlobal, npmLocation, end] =
    reply;
  if (reply.length !== 9 || end !== "end") {
    throw parallelOutputError("npx-path-reply", undefined, {
      npxReplyLines: reply.length,
      npxEndLine: reply.lastIndexOf("end") + 1,
    });
  }
  if (runPath !== cwdReal) throw parallelOutputError("npx-cwd-mismatch");
  if (changesNodeRuntime(nodeOptions)) throw parallelOutputError("npx-node-options");
  if ((npmGlobal && npmGlobal !== "false") || npmLocation === "global")
    throw parallelOutputError("npx-global-mode");
  if (!path.isAbsolute(node ?? "")) throw parallelOutputError("npx-node-path");
  if (!path.isAbsolute(prefix ?? "")) throw parallelOutputError("npx-prefix-not-absolute");
  if (
    !path.isAbsolute(launcher ?? "") ||
    path.basename(launcher) !== "tspc" ||
    realpathSync.native(launcher) !== compiler
  )
    throw parallelOutputError("npx-tspc-launcher-mismatch");
  const realPrefix = realpathSync.native(prefix);
  const binDir = realpathSync.native(path.dirname(launcher));
  const bins = [...localBins.values()];
  if (shellPrefix !== undefined && shellPrefix !== realPrefix)
    throw parallelOutputError("npm-npx-workspace-root-mismatch");
  if (!pathIsInside(realPrefix, cwdReal)) throw parallelOutputError("npx-prefix-outside-workspace");
  if (
    !bins.includes(binDir) ||
    ![...localBins.keys()].some((project) => pathIsInside(project, realPrefix))
  )
    throw parallelOutputError("npx-tspc-bin-outside-workspace");
  for (const project of [prefix && path.join(prefix, "package.json"), npmManifest]) {
    if (
      project &&
      !inspected.has(project) &&
      lstatSync(project, { throwIfNoEntry: false }) &&
      declaresTspc(await packageManifest(project))
    )
      throw parallelOutputError("npx-project-declares-tspc");
  }
  const runtime = realpathSync.native(node);
  // Unlike npx --call, npx tspc can prepend its selected launcher directory to PATH.
  for (const bin of bins) {
    const candidate = path.join(bin, "node");
    if (
      lstatSync(candidate, { throwIfNoEntry: false }) &&
      realpathSync.native(candidate) !== runtime
    )
      throw parallelOutputError("npx-node-shadowed");
  }
  return { manifest, compiler, runtime, version };
}

async function runtimeFiles(folder: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const file = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Linked compiler runtime file");
    if (entry.isDirectory()) files.push(...(await runtimeFiles(file)));
    else if (entry.isFile() && /\.(?:[cm]?js|json|node)$/.test(entry.name)) files.push(file);
  }
  return files;
}

async function runtimePackageInputs(
  manifest: string,
  from: string,
  resolve: (from: string, name: string) => string,
  packages: Map<string, Record<string, string>>,
): Promise<void> {
  if (packages.has(manifest)) return;
  const resolved = Object.create(null) as Record<string, string>;
  packages.set(manifest, resolved);
  const info = await packageManifest(manifest);
  for (const name of Object.keys({ ...info.dependencies, ...info.optionalDependencies })) {
    const entry = resolve(from, name);
    resolved[name] = entry;
    for (let folder = path.dirname(entry); ; folder = path.dirname(folder)) {
      const candidate = path.join(folder, "package.json");
      if (
        lstatSync(candidate, { throwIfNoEntry: false }) &&
        (await packageManifest(candidate)).name === name
      ) {
        await runtimePackageInputs(candidate, entry, resolve, packages);
        break;
      }
      if (path.dirname(folder) === folder)
        throw new Error("Compiler dependency package unavailable");
    }
  }
}

async function tsPatchInputs(
  patchManifest: string,
  compiler: string,
  config: string,
  plugins: unknown,
) {
  const resolutions: [from: string, name: string, entry: string][] = [];
  const resolve = (from: string, name: string) => {
    const entry = createRequire(from).resolve(name);
    resolutions.push([from, name, entry]);
    return entry;
  };
  const library = resolve(compiler, "typescript");
  const packages = new Map<string, Record<string, string>>();
  const transformer = await resolvePathTransformer(config, plugins, library, resolve);
  if (transformer === undefined) return;
  await runtimePackageInputs(patchManifest, patchManifest, resolve, packages);
  if (transformer)
    await runtimePackageInputs(transformer.file, transformer.entry, resolve, packages);
  const lib = path.dirname(library);
  const readRuntimeFiles = async () =>
    (
      await Promise.all(
        [...packages.keys()].map((manifest) => runtimeFiles(path.dirname(manifest))),
      )
    )
      .flat()
      .sort();
  const runtime = await readRuntimeFiles();
  return {
    resolutions,
    async runtimeFilesChanged() {
      return JSON.stringify(await readRuntimeFiles()) !== JSON.stringify(runtime);
    },
    files: [
      library,
      ...["tsc.js", "_tsc.js"]
        .map((name) => path.join(lib, name))
        .filter((file) => lstatSync(file, { throwIfNoEntry: false })),
      ...packages.keys(),
      ...Array.from(packages.values()).flatMap((entries) => Object.values(entries)),
      ...runtime,
    ],
  };
}

async function tsPatchCacheIdentity(
  patch: NonNullable<Awaited<ReturnType<typeof resolveTsPatch>>>,
  compilerPackage: string,
  config: string,
) {
  const lib = path.join(path.dirname(compilerPackage), "lib");
  const from = path.join(path.dirname(patch.manifest), "module/get-live-module.js");
  const liveRequire = createRequire(from);
  if (liveRequire.resolve("typescript") !== path.join(lib, "typescript.js"))
    throw new Error("Unexpected ts-patch compiler library");
  const tsc = path.join(lib, "_tsc.js");
  const content = await readFile(tsc);
  const inputs = await tsPatchInputs(patch.manifest, patch.compiler, config, undefined);
  if (!inputs) throw new Error("Unverified ts-patch compiler inputs");
  const node = lstatSync(patch.runtime, { bigint: true });
  const key = await compilerInputsFingerprint("", {
    config: JSON.stringify([
      sha256(content),
      inputs.resolutions,
      patch.runtime,
      [node.dev, node.ino, node.size, node.mtimeNs, node.ctimeNs].map(String),
    ]),
    files: [...new Set([compilerPackage, patch.compiler, ...inputs.files])]
      .filter((file) => file !== tsc)
      .sort(),
  });
  return { key, originalHash: createHash("md5").update(content).digest("hex") };
}

async function resolvePathTransformer(
  config: string,
  plugins: unknown,
  library: string,
  resolve = (from: string, name: string) => createRequire(from).resolve(name),
) {
  if (plugins === undefined || (Array.isArray(plugins) && !plugins.length)) return null;
  if (
    !Array.isArray(plugins) ||
    plugins.some(
      (plugin) =>
        plugin?.transform !== pathTransformer ||
        plugin.customTransformers ||
        plugin.transformProgram ||
        plugin.resolvePathAliases ||
        plugin.tsConfig ||
        plugin.import,
    )
  )
    return;
  const entry = resolve(config, pathTransformer);
  const file = path.join(path.dirname(path.dirname(entry)), "package.json");
  const manifest = await packageManifest(file);
  if (manifest.name !== pathTransformer || !manifest.version?.startsWith("3.")) return;
  if (resolve(entry, "typescript") !== library) return;
  return { file, entry };
}

async function transformerApiDecision(transformer: {
  file: string;
  entry: string;
}): Promise<TspcApiDecision> {
  // resolvePathTransformer verifies the package one directory above the entry.
  // ts-patch reads the nearest manifest, which can override CLI JSDoc parsing.
  const nested = path.join(path.dirname(transformer.entry), "package.json");
  if (lstatSync(nested, { throwIfNoEntry: false })) return "transformer-nested-manifest";
  const manifest = await packageManifest(transformer.file);
  if (manifest.version !== "3.5.6") return "unsupported-transformer-version";
  if (manifest.tsp !== undefined) return "transformer-tsp-metadata";
  return "selected";
}

function splitCompilerCommand(command: string): string[] | undefined {
  const args: string[] = [];
  let token = "";
  let quote: string | undefined;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      token += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else token += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char.trim()) {
      token += char;
    } else if (token) {
      args.push(token);
      token = "";
    }
  }
  if (escaped || quote) return;
  if (token) args.push(token);
  return args;
}

export function usesTsPatch(remote: CompilerRemoteOptions | undefined): boolean {
  return splitCompilerCommand(remote?.compilerInstance ?? "")?.[0] === "tspc";
}

export function hasSdkDeclarationOverride(compilerInstance?: string): boolean {
  if (!compilerInstance || compilerInstance === "tsc" || compilerInstance === "tspc") return false;
  const command = splitCompilerCommand(compilerInstance);
  return (
    (command?.[0] === "tsc" || command?.[0] === "tspc") && command.some(isSdkDeclarationOption)
  );
}

export function sdkBuildInfoBypass(
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
): SdkBuildInfoBypass | undefined {
  if (!remote) return;
  // Only the SDK's default state under the app root can be safely invalidated.
  // Check the SDK context itself even when dts.cwd overrides the compiler cwd.
  if (!sdkUsesDirectory(remote.context, appDir)) return "sdk-context-unverified";
  const command = splitCompilerCommand(remote.compilerInstance ?? "tsc");
  const args = command?.slice(1) ?? [];
  if (args.some((arg) => /^--?tsbuildinfofile(?:=|$)/i.test(arg))) return "custom-build-info";
  // Response files can nest or change before emit. Leave their expansion and
  // incremental state entirely to the original compiler invocation.
  if (args.some((arg) => arg.startsWith("@"))) return "compiler-response-file";
  // The SDK overlays the project's own options on its defaults. Reading JSONC
  // here avoids loading a potentially patched TypeScript before preflight.
  const file = path.resolve(appDir, remote.tsConfigPath ?? "tsconfig.json");
  try {
    const errors: ParseError[] = [];
    const project: unknown = parseJsonc(decodeProject(readFileSync(file)), errors, {
      allowTrailingComma: true,
    });
    if (errors.length || !isRecord(project)) return "compiler-config-unverified";
    if (
      isRecord(project.compilerOptions) &&
      Object.hasOwn(project.compilerOptions, "tsBuildInfoFile")
    )
      return "custom-build-info";
  } catch (error) {
    // Let the SDK handle unreadable projects without overriding their state.
    if (!isRecord(error) || error.code !== "ENOENT") return "compiler-config-unverified";
  }
}

// A direct SDK emit can follow an isolated emit that replaced the declarations
// without updating the SDK's persistent build info. Hooks and compiler arguments
// can disable parallel generation, but the SDK still needs a fresh incremental state.
export async function needsPrivateSdkBuildInfo(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
  configuredCwd: string | undefined,
): Promise<boolean> {
  if (!remote || remote.implementation) return false;
  const compiler = splitCompilerCommand(remote.compilerInstance ?? "tsc")?.[0];
  if (compiler !== "tsc" && compiler !== "tspc") return false;
  try {
    if (!(await knownDtsSdk(mfRequire))) return false;
    const cwd = path.resolve(appDir, configuredCwd ?? remote.context ?? appDir);
    const appRequire = createRequire(path.join(cwd, "package.json"));
    const ts = await packageManifest(appRequire.resolve("typescript/package.json"));
    return ts.version?.startsWith("5.") === true;
  } catch {
    // Keep the original SDK command for an unknown toolchain.
    return false;
  }
}

export async function sdkRetainsTypes(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  compiler: ParallelCompilerContext,
  measure: MeasureGenerationPhase,
): Promise<boolean> {
  if (
    !remote ||
    compiler.typeScriptVersion !== "5.9.3" ||
    remote.implementation ||
    remote.afterGenerate ||
    remote.extractRemoteTypes ||
    remote.extractThirdParty
  )
    return false;
  try {
    if (!(await knownDtsSdk(mfRequire))) return false;
    // The checked SDK versions overlay the raw project's own options on their
    // incremental defaults before they discover dependencies. Inherited options
    // do not override those defaults in the emitted project.
    if (remote.tsConfigPath && remote.context && remote.deleteTypesFolder !== true) {
      const file = path.resolve(remote.context, remote.tsConfigPath);
      const defaults = await measure(
        "inputSdkConfigMs",
        async () => {
          const project: unknown = JSON.parse(decodeProject(await readFile(file)));
          if (!isRecord(project)) return false;
          const options = project.compilerOptions ?? {};
          return (
            isRecord(options) &&
            !Object.hasOwn(options, "incremental") &&
            !Object.hasOwn(options, "tsBuildInfoFile")
          );
        },
        "retained-types-config",
      ).catch(() => false);
      if (defaults) return true;
    }
    const { retrieveRemoteConfig } = mfRequire("@module-federation/dts-plugin/core") as {
      retrieveRemoteConfig(options: CompilerRemoteOptions): {
        remoteOptions?: CompilerRemoteOptions;
      };
    };
    return await measure(
      "inputSdkConfigMs",
      async () => retrieveRemoteConfig(remote).remoteOptions?.deleteTypesFolder === false,
      "retained-types-sdk",
    );
  } catch {
    return false;
  }
}

function compilerResolution(stdout: string) {
  const files: string[] = [];
  const manifests = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (path.isAbsolute(line)) files.push(line);
    const manifest =
      /^Found 'package\.json' at '(.*)'\.$/.exec(line)?.[1] ??
      /^File '(.*[\\/]package\.json)' (?:exists|does not exist)\b/.exec(line)?.[1];
    if (manifest && path.isAbsolute(manifest)) manifests.add(manifest);
  }
  return { files, packageManifests: [...manifests].sort() };
}

function hasCompilerTransformers(plugins: unknown): boolean {
  // An installed patch can load transformers even when invoked as tsc.
  return (
    plugins !== undefined &&
    (!Array.isArray(plugins) ||
      plugins.some(
        (plugin) =>
          !plugin ||
          typeof plugin.name !== "string" ||
          plugin.transform !== undefined ||
          plugin.customTransformers,
      ))
  );
}

export async function prepareCompilerOutput(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
  configuredCwd: string | undefined,
  local: boolean,
  prepareStage: (
    readAssets: (options: CompilerRemoteOptions) => { apiTypesPath: string; zipTypesPath: string },
  ) => ReturnType<typeof stageTypesOutput>,
  measure: MeasureGenerationPhase,
  parallelCompiler?: ParallelCompilerContext,
  tsPatchCache?: TsPatchCache,
  tscCacheInputs?: CompilerInputs,
  emitConfigDirectory?: string,
  recordTspcApi?: CompilerMeasurements["recordTspcApi"],
  experimentalTspcApi = false,
  tspcCacheZipPath?: string,
): Promise<CompilerOutput | undefined> {
  const requireWritePaths = parallelCompiler !== undefined;
  const unavailable = (check: string, cause?: unknown): undefined => {
    if (requireWritePaths) throw parallelOutputError(check, cause);
  };
  const command = splitCompilerCommand(remote?.compilerInstance ?? "tsc");
  if (!remote) return unavailable("missing-sdk-remote");
  if (remote.afterGenerate) return unavailable("after-generate-hook");
  if (remote.implementation) return unavailable("custom-sdk-implementation");
  if (!command?.length) return unavailable("invalid-compiler-command");
  const [compiler, ...args] = command;
  if (compiler !== "tsc" && compiler !== "tspc") return unavailable("unsupported-compiler");
  if (
    args.length &&
    (args.length !== 2 || args[0] !== "--pretty" || !/^(true|false)$/.test(args[1]))
  )
    return unavailable("unsupported-compiler-arguments");
  if (compiler === "tsc" && (changesNodeRuntime(process.env.NODE_OPTIONS) || process.env.NODE_PATH))
    return unavailable("tsc-node-environment");
  const checkWritePaths =
    local &&
    (compiler === "tsc" || requireWritePaths) &&
    !remote.extractRemoteTypes &&
    !remote.extractThirdParty;
  if (requireWritePaths && !checkWritePaths) return unavailable("remote-types-extraction");
  if (local && !checkWritePaths && remote.deleteTypesFolder !== true) return;
  let check = "sdk-compiler-context";
  try {
    const {
      retrieveRemoteConfig,
      retrieveMfTypesPath,
      retrieveTypesAssetsInfo,
      retrieveTypesZipPath,
      retrieveOriginalOutDir,
    } = mfRequire("@module-federation/dts-plugin/core") as {
      retrieveRemoteConfig(options: CompilerRemoteOptions): {
        tsConfig: SdkTsConfig;
        mapComponentsToExpose: Record<string, string>;
        remoteOptions?: CompilerRemoteOptions;
      };
      retrieveMfTypesPath(config: SdkTsConfig, options: CompilerRemoteOptions): string;
      retrieveTypesZipPath?(typesPath: string, options: CompilerRemoteOptions): string;
      retrieveOriginalOutDir?(config: SdkTsConfig, options: CompilerRemoteOptions): string;
      retrieveTypesAssetsInfo(options: CompilerRemoteOptions): {
        apiTypesPath: string;
        zipTypesPath: string;
      };
    };
    const { dtsEntry, sdkRequire, cwd, directory, appRequire } =
      parallelCompiler ?? compilerContext(mfRequire, remote, appDir, configuredCwd);
    const readSdkConfig = (options: CompilerRemoteOptions) =>
      measure("inputSdkConfigMs", async () => retrieveRemoteConfig(options), "sdk-config");
    // Let execFile drain npm's stdout before the SDK's synchronous project scan blocks the event loop.
    check = "resolve-ts-patch";
    const patch =
      compiler === "tspc"
        ? await measure(
            "inputRuntimeMs",
            async () =>
              resolveTsPatch(
                cwd,
                parallelCompiler
                  ? parallelCompiler.patchLauncher
                  : await tsPatchLauncher(appRequire),
                requireWritePaths,
                measure,
              ),
            "resolve-ts-patch",
          )
        : undefined;
    check = "compiler-package";
    const compilerRequire = patch ? createRequire(patch.compiler) : appRequire;
    const compilerPackage = compilerRequire.resolve(
      "typescript/package.json",
      patch
        ? undefined
        : {
            paths: [cwd, appDir],
          },
    );
    const { bin } = JSON.parse(await readFile(compilerPackage, "utf8")) as {
      bin?: string | { tsc?: string };
    };
    const executable =
      patch?.compiler ??
      path.resolve(
        path.dirname(compilerPackage),
        typeof bin === "string" ? bin : (bin?.tsc ?? "./bin/tsc"),
      );

    check = "sdk-config";
    const { tsConfig, mapComponentsToExpose, remoteOptions } = await readSdkConfig(remote);
    const file = path.join(directory, `mf-dashboard-inputs-${randomUUID()}.json`);
    const config = JSON.stringify(tsConfig);
    let triedPatchCache = false;
    const withCompilerRequest = async <T>(contents: string, read: () => Promise<T>) => {
      await mkdir(directory, { recursive: true });
      await writeFile(file, contents, { flag: "wx" });
      try {
        return await read();
      } finally {
        await rm(file, { force: true });
      }
    };
    const readCompiler = (
      option: "--listFilesOnly" | "--showConfig",
      project = config,
      traceResolution = option === "--listFilesOnly",
      apiOptions?: NonNullable<SdkTsConfig["compilerOptions"]>,
    ) =>
      withCompilerRequest(project, async () => {
        const readCli = async () =>
          measure(
            "inputCompilerMs",
            () =>
              run(
                patch?.runtime ?? process.execPath,
                [
                  executable,
                  ...args,
                  option,
                  ...(traceResolution ? ["--traceResolution"] : []),
                  // Listing inputs must not write traces when an inherited config changes.
                  ...(requireWritePaths && option === "--listFilesOnly"
                    ? ["--generateTrace", "null"]
                    : []),
                  "--pretty",
                  "false",
                  "--project",
                  file,
                ],
                {
                  cwd,
                  encoding: "utf8",
                  timeout: 60_000,
                  maxBuffer: (option === "--listFilesOnly" ? 64 : 16) * 1024 * 1024,
                  ...(patch &&
                    !requireWritePaths && { env: { ...process.env, TSP_SKIP_CACHE: "true" } }),
                },
              ),
            option,
          ).then(({ stdout }) => stdout);
        const readApi = async () => {
          if (!apiOptions || !patch) return;
          let invalidOutput = false;
          const output = await measure(
            "inputCompilerMs",
            async () => {
              const { stdout } = await run(
                patch.runtime,
                [
                  "-e",
                  compilerProgramProbe,
                  compilerRequire.resolve("typescript"),
                  file,
                  JSON.stringify(apiOptions),
                ],
                { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
              );
              const files = stdout.trimEnd().split(/\r?\n/);
              if (files.some((file) => !path.isAbsolute(file))) {
                invalidOutput = true;
                throw new Error("Unverified Compiler API file list");
              }
              return stdout;
            },
            "tspc-files-api",
          ).catch((error: unknown) => {
            const failure = tspcApiProcessFailure(error);
            recordTspcApi?.(
              invalidOutput
                ? "cli-fallback-unverified-file-list"
                : tspcApiProbeFailure(failure?.kind === "exit-code" ? failure.exitCode : undefined),
              failure,
            );
            return undefined;
          });
          if (output !== undefined) recordTspcApi?.("selected");
          return output;
        };
        const read = async () => (await readApi()) ?? readCli();
        if (option !== "--listFilesOnly" || triedPatchCache || !tsPatchCache) return read();
        triedPatchCache = true;
        if (
          patch?.version !== "3.3.0" ||
          parallelCompiler?.typeScriptVersion !== "5.9.3" ||
          process.env.TSP_SKIP_CACHE === "true"
        ) {
          tsPatchCache.report?.({
            action: "skipped",
            reason:
              process.env.TSP_SKIP_CACHE === "true" ? "skip-cache-env" : "unsupported-toolchain",
          });
          return read();
        }
        const cache = await prepareTsPatchCache(tsPatchCache, () =>
          tsPatchCacheIdentity(patch, compilerPackage, file),
        );
        let warmed = false;
        let warmUpFailure: TspcApiDecision = "cli-fallback-warm-up-failed";
        try {
          // Warm or load the same private patched executable before handing it to the SDK.
          if (apiOptions) {
            await measure(
              "inputCompilerMs",
              async () => {
                const { stdout } = await run(patch.runtime, [executable, "--version"], {
                  cwd,
                  encoding: "utf8",
                  timeout: 60_000,
                  maxBuffer: 16 * 1024,
                });
                if (stdout.trim() !== "Version 5.9.3") {
                  warmUpFailure = "cli-fallback-unexpected-version";
                  throw new Error("Unexpected tspc version");
                }
              },
              "tspc-cache-warm-up",
            );
            await cache?.save();
            warmed = true;
          }
          const stdout = await read();
          if (!warmed) await cache?.save();
          return stdout;
        } catch (error) {
          if (!cache?.hit && (!apiOptions || warmed)) throw error;
          if (apiOptions && !warmed) recordTspcApi?.(warmUpFailure, tspcApiProcessFailure(error));
          if (cache?.hit) {
            await cache.reject();
            tsPatchCache.report?.({ action: "fallback", reason: "seeded-probe-failed" });
          }
          process.env.TSP_CACHE_DIR = await mkdtemp(
            path.join(path.dirname(tsPatchCache.directory), "ts-patch-cold-"),
          );
          return readCli();
        }
      });
    const keepsTypes = (remoteOptions?.deleteTypesFolder ?? remote.deleteTypesFolder) === false;
    const readOptions = async (project = config) => {
      if (requireWritePaths && keepsTypes && patch?.version === "3.3.0") {
        try {
          const liveCompiler = path.join(path.dirname(patch.manifest), "module/get-live-module.js");
          const ts = createRequire(liveCompiler)("typescript") as TypeScriptConfigApi;
          const parseConfig = ts.getParsedCommandLineOfConfigFile;
          if (
            ts.version === "5.9.3" &&
            typeof parseConfig === "function" &&
            realpathSync.native(ts.sys.getCurrentDirectory()) === realpathSync.native(cwd)
          ) {
            // Use the SDK's temporary project directory for relative paths.
            const parsed = await withCompilerRequest(project, async () =>
              parseConfig(file, undefined, {
                ...ts.sys,
                onUnRecoverableConfigFileDiagnostic() {},
              }),
            );
            if (parsed && !parsed.errors.length && parsed.options) return parsed.options;
          }
        } catch {
          // Use the compiler CLI if the config API cannot read this project.
        }
      }
      return (JSON.parse(await readCompiler("--showConfig", project)) as SdkTsConfig)
        .compilerOptions;
    };
    let effectiveOptions: ReturnType<typeof readOptions> | undefined;
    const showConfig = () => (effectiveOptions ??= readOptions());
    const assertSupportedPlugins = async (plugins: unknown) => {
      const check = "compiler-transformers-unverified";
      try {
        const supported = patch
          ? !(Array.isArray(plugins) && plugins.some((plugin) => plugin?.isEsm)) &&
            (await resolvePathTransformer(file, plugins, compilerRequire.resolve("typescript"))) !==
              undefined
          : !hasCompilerTransformers(plugins);
        if (supported) return;
      } catch (cause) {
        throw parallelOutputError(check, cause);
      }
      throw parallelOutputError(check);
    };
    const listFiles = async (
      project: SdkTsConfig,
      options: SdkTsConfig["compilerOptions"],
      traceResolution: boolean,
      apiOptions?: NonNullable<SdkTsConfig["compilerOptions"]>,
    ) => {
      if (requireWritePaths) {
        if (!options) throw parallelOutputError("compiler-options-unavailable");
        // Keep a changed extends from introducing a transformer between preflight and the probe.
        project = {
          ...project,
          compilerOptions: { ...project.compilerOptions, plugins: options.plugins ?? [] },
        };
      }
      return compilerResolution(
        await readCompiler("--listFilesOnly", JSON.stringify(project), traceResolution, apiOptions),
      );
    };
    const keepsCompilerConfig = (remoteOptions?.deleteTsConfig ?? remote.deleteTsConfig) === false;
    const canStage =
      typeof retrieveTypesAssetsInfo === "function" &&
      (remoteOptions?.abortOnError ?? remote.abortOnError) !== false &&
      !keepsTypes &&
      !keepsCompilerConfig;
    check = "compiler-options";
    const originalOptions =
      canStage || patch || checkWritePaths || keepsTypes
        ? await showConfig().catch((cause) => unavailable("compiler-options", cause))
        : undefined;
    if (requireWritePaths && originalOptions?.generateTrace) return unavailable("compiler-trace");
    const incremental =
      originalOptions?.incremental === true || originalOptions?.composite === true;
    const shouldStage =
      canStage && !originalOptions?.outFile && !originalOptions?.declarationMap && incremental;
    check = "stage-assets";
    const staged = shouldStage
      ? await measure(
          "inputSdkConfigMs",
          async () => prepareStage(retrieveTypesAssetsInfo),
          "stage-assets",
        )
      : undefined;
    const freshBuildInfo =
      incremental &&
      !staged &&
      (Boolean(patch) || keepsTypes || originalOptions?.declarationMap === true);
    const writePaths = async (
      stagedOptions?: SdkTsConfig["compilerOptions"],
      stagedFiles?: readonly string[],
      project = tsConfig,
    ) => {
      if (!remoteOptions) throw parallelOutputError("sdk-write-options-unavailable");
      const effective = (await showConfig()) ?? {};
      const emissionOptions = staged ? stagedOptions : effective;
      const { plugins } = emissionOptions ?? effective;
      await assertSupportedPlugins(plugins);
      let verifiedEmitProject: SdkTsConfig | undefined;
      if (requireWritePaths && patch) {
        // The SDK reads its base again at emit. Give it a worker-owned project with the
        // approved plugins explicit, including [] when the original had no transformers.
        const base = project.extends;
        if (
          !emitConfigDirectory ||
          !base ||
          !path.isAbsolute(base) ||
          !(await knownDtsSdk(mfRequire))
        )
          throw parallelOutputError("sdk-emit-config-unsupported");
        const target = staged?.options ?? remote;
        const emitted = path.join(emitConfigDirectory, `tspc-emit-${randomUUID()}.json`);
        const pinned = plugins ?? [];
        const compilerOptions = project.compilerOptions;
        await measure(
          "inputSdkConfigMs",
          async () => {
            await writeFile(
              emitted,
              JSON.stringify({
                extends: base,
                compilerOptions: {
                  ...Object.fromEntries(
                    Object.entries(compilerOptions ?? {}).filter(
                      ([name]) => !sdkEmitOverrides.has(name),
                    ),
                  ),
                  plugins: pinned,
                },
              }),
              { flag: "wx", mode: 0o600 },
            );
            const bound = await readSdkConfig({ ...target, tsConfigPath: emitted });
            // A new base directory can change implicit include, references or SDK defaults.
            // Only admit the wrapper when SDK discovery and compiler semantics are preserved.
            if (
              !isDeepStrictEqual(bound.tsConfig, {
                ...project,
                extends: emitted,
                compilerOptions: { ...compilerOptions, plugins: pinned },
              }) ||
              !isDeepStrictEqual(bound.mapComponentsToExpose, mapComponentsToExpose) ||
              (bound.remoteOptions?.deleteTypesFolder ?? target.deleteTypesFolder) !==
                (staged ? true : remoteOptions.deleteTypesFolder) ||
              !isDeepStrictEqual(await readOptions(JSON.stringify(bound.tsConfig)), {
                ...emissionOptions,
                plugins: pinned,
              })
            )
              throw parallelOutputError("sdk-emit-config-mismatch");
            output.emitConfig = { path: emitted, original: base, compilerDirectory: directory };
            verifiedEmitProject = bound.tsConfig;
          },
          "sdk-emit-plugins",
        );
      }
      const { outDir, declarationDir, tsBuildInfoFile, outFile, incremental, composite } =
        effective;
      // An inherited outFile can emit a companion .d.ts outside the declaration tree.
      if (!outDir) throw parallelOutputError("compiler-out-dir-unavailable");
      if (outFile) throw parallelOutputError("compiler-out-file");
      const configuredBuildInfo = tsConfig.compilerOptions?.tsBuildInfoFile;
      // --showConfig can report a placeholder when TypeScript infers a build-info path.
      if ((incremental || composite) && (!tsBuildInfoFile?.trim() || !configuredBuildInfo?.trim()))
        throw parallelOutputError("compiler-build-info-path-unavailable");
      const typesPath = retrieveMfTypesPath(tsConfig, remoteOptions);
      const exposes = Object.keys(mapComponentsToExpose);
      const { apiTypesPath, zipTypesPath } = await measure(
        "inputSdkConfigMs",
        async () => {
          if (
            requireWritePaths &&
            keepsTypes &&
            remote.outputDir &&
            remote.outputDir === remoteOptions.outputDir &&
            remoteOptions.typesFolder &&
            tsConfig.files?.length &&
            exposes.length &&
            retrieveTypesZipPath &&
            retrieveOriginalOutDir
          ) {
            try {
              if (await knownDtsSdk(mfRequire)) {
                // These SDK versions derive assets from the explicit output directory.
                const zipTypesPath = retrieveTypesZipPath(typesPath, remoteOptions);
                const apiTypesPath = remoteOptions.generateAPITypes
                  ? path.join(
                      retrieveOriginalOutDir(tsConfig, remoteOptions),
                      `${remoteOptions.typesFolder}.d.ts`,
                    )
                  : "";
                if (
                  path.isAbsolute(zipTypesPath) &&
                  (!apiTypesPath || path.isAbsolute(apiTypesPath))
                )
                  return { apiTypesPath, zipTypesPath };
              }
            } catch {
              // Let the SDK resolve assets if its version or helpers cannot be verified.
            }
          }
          return retrieveTypesAssetsInfo(remote);
        },
        "sdk-write-paths",
      );
      const sdkPaths = remoteOptions.generateAPITypes
        ? [zipTypesPath, apiTypesPath]
        : [zipTypesPath];
      if (![typesPath, ...sdkPaths].every(path.isAbsolute))
        throw parallelOutputError("sdk-write-paths-not-absolute");
      const entries = exposes.map((expose) =>
        path.join(typesPath, `${expose === "." ? "index" : expose}.d.ts`),
      );
      const paths = [cwd, directory, ...sdkPaths, ...entries];
      if (tsBuildInfoFile) paths.push(path.resolve(directory, tsBuildInfoFile));
      // SDK cleanup also uses the original value relative to its context or process CWD.
      if (configuredBuildInfo) {
        paths.push(path.resolve(remoteOptions.context ?? appDir, configuredBuildInfo));
        paths.push(path.resolve(appDir, configuredBuildInfo));
      }
      const declarationTrees = [typesPath, path.resolve(directory, outDir)];
      if (declarationDir) declarationTrees.push(path.resolve(directory, declarationDir));
      if (requireWritePaths) {
        if (!emissionOptions?.rootDir) throw parallelOutputError("compiler-root-dir-unavailable");
        if (emissionOptions.generateTrace) throw parallelOutputError("compiler-trace");
        if (!patch) {
          const current = await readSdkConfig(staged?.options ?? remote);
          const currentConfig = JSON.stringify(current.tsConfig);
          if (
            currentConfig !== JSON.stringify(project) ||
            JSON.stringify(current.mapComponentsToExpose) !==
              JSON.stringify(mapComponentsToExpose) ||
            JSON.stringify(await readOptions(currentConfig)) !== JSON.stringify(emissionOptions)
          )
            throw parallelOutputError("tsc-config-changed");
        }
        const root = path.resolve(directory, emissionOptions.rootDir);
        let apiOptions: typeof emissionOptions | undefined;
        if (patch) {
          let decision: TspcApiDecision;
          const flag = process.env[TSPC_API_ENV];
          if (experimentalTspcApi !== true && flag !== "true")
            decision = flag === undefined ? "environment-unset" : "environment-disabled";
          else if (patch.version !== "3.3.0") decision = "unsupported-ts-patch-version";
          else if (parallelCompiler?.typeScriptVersion !== "5.9.3")
            decision = "unsupported-typescript-version";
          else if (staged) decision = "staged-output";
          else if (!keepsTypes) decision = "types-not-retained";
          else if (!output.emitConfig) decision = "emit-config-unverified";
          else {
            decision = "transformer-resolution-failed";
            try {
              const transformer = await resolvePathTransformer(
                file,
                plugins,
                compilerRequire.resolve("typescript"),
              );
              if (transformer === null) decision = "selected";
              else if (!transformer) decision = "transformer-unverified";
              else {
                decision = "transformer-manifest-failed";
                decision = await transformerApiDecision(transformer);
              }
            } catch {
              // Keep the failed check in the log and continue with the patched CLI.
            }
          }
          if (decision === "selected") apiOptions = { ...emissionOptions, plugins: plugins ?? [] };
          else recordTspcApi?.(decision);
        }
        // Hashing inputs or preparing staged output can yield while an import changes.
        // Only the current tsc graph can prove where this emit will write declarations.
        const files =
          (patch && stagedFiles) ||
          (
            await listFiles(project, emissionOptions, false, apiOptions).catch((cause) => {
              throw parallelOutputError("compiler-graph-probe-failed", cause);
            })
          ).files;
        if (!patch && stagedFiles && JSON.stringify(files) !== JSON.stringify(stagedFiles))
          throw parallelOutputError("tsc-staged-graph-changed");
        const realRoot = realpathSync.native(root);
        // TypeScript can emit a declaration beside a source outside rootDir, even on TS6059.
        // Its declaration suffixes are case-sensitive even on case-insensitive file systems.
        if (
          !files.length ||
          files.some(
            (file) =>
              !/\.d\.[cm]?ts$/.test(file) &&
              (!pathIsInside(root, file) || !pathIsInside(realRoot, realpathSync.native(file))),
          )
        )
          throw parallelOutputError("compiler-graph-outside-root-dir");
        if (
          tscCacheInputs &&
          (JSON.stringify([config, mapComponentsToExpose, remote.generateAPITypes]) !==
            tscCacheInputs.config ||
            (!staged &&
              JSON.stringify([compilerPackage, executable, ...files]) !==
                JSON.stringify(tscCacheInputs.files)))
        )
          throw parallelOutputError("tsc-cache-graph-changed");
        if (
          tspcCacheZipPath === zipTypesPath &&
          patch?.version === "3.3.0" &&
          parallelCompiler?.typeScriptVersion === "5.9.3" &&
          keepsTypes &&
          !staged &&
          !args.length &&
          emitConfigDirectory &&
          verifiedEmitProject &&
          remoteOptions.abortOnError !== false
        ) {
          try {
            const transformer = await resolvePathTransformer(
              file,
              plugins,
              compilerRequire.resolve("typescript"),
            );
            if (
              transformer === null ||
              (transformer &&
                (await transformerApiDecision(transformer)) === "selected" &&
                Array.isArray(plugins) &&
                plugins.every((plugin) =>
                  Object.keys(plugin).every(
                    (key) =>
                      key === "transform" ||
                      (key === "afterDeclarations" && typeof plugin[key] === "boolean") ||
                      (key === "exclude" &&
                        Array.isArray(plugin[key]) &&
                        plugin[key].every((value: unknown) => typeof value === "string")),
                  ),
                ))
            ) {
              const patchedLibrary = path.join(
                path.dirname(patch.manifest),
                "compiler/typescript.js",
              );
              if (!lstatSync(patchedLibrary, { throwIfNoEntry: false })?.isFile())
                throw new Error("Missing patched TypeScript library for ZIP verification");
              const emitProject = JSON.stringify(verifiedEmitProject);
              const proofBuildInfo = path.join(emitConfigDirectory, "tspc-zip-proof.tsbuildinfo");
              const dtsManifest = mfRequire.resolve("@module-federation/dts-plugin/package.json");
              const api = remoteOptions.generateAPITypes ? apiTypesPath : undefined;
              const variableEnv = new Set([
                GENERATION_REGISTRY_ENV,
                "TMPDIR",
                "TSP_CACHE_DIR",
                "npm_config_cache",
              ]);
              const environment = Object.entries(process.env)
                .filter(([name]) => !variableEnv.has(name))
                .sort();
              const identity = JSON.stringify([
                config,
                mapComponentsToExpose,
                remoteOptions,
                { ...emissionOptions, configFilePath: undefined },
                cwd,
                zipTypesPath,
                api,
                declarationTrees,
                patch.runtime,
                process.platform,
                process.arch,
                environment,
              ]);
              output.tspcZipCheck = {
                inputs: async (workspaceFingerprint) => {
                  const patchInputs = await tsPatchInputs(
                    patch.manifest,
                    patch.compiler,
                    file,
                    plugins,
                  );
                  if (!patchInputs) throw new Error("Unverified transformer runtime");
                  const sdkPackages = new Map<string, Record<string, string>>();
                  await runtimePackageInputs(
                    dtsManifest,
                    dtsEntry,
                    (from, name) => createRequire(from).resolve(name),
                    sdkPackages,
                  );
                  const sdkFiles = (
                    await Promise.all(
                      [...sdkPackages.keys()].map((manifest) =>
                        runtimeFiles(path.dirname(manifest)),
                      ),
                    )
                  ).flat();
                  const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(patch.runtime, {
                    bigint: true,
                  });
                  return compilerInputsFingerprint(workspaceFingerprint, {
                    config: JSON.stringify([
                      identity,
                      patchInputs.resolutions.map(([from, name, entry]) => [
                        from === file ? directory : from,
                        name,
                        entry,
                      ]),
                      [...sdkPackages],
                      [dev, ino, size, mtimeNs, ctimeNs].map(String),
                    ]),
                    files: [
                      ...new Set([
                        compilerPackage,
                        executable,
                        patchedLibrary,
                        ...patchInputs.files,
                        ...sdkFiles,
                        ...files,
                      ]),
                    ].sort(),
                  });
                },
                outputs: () => tspcOutputFingerprint(appDir, declarationTrees, api),
                verifyDeclarations: async () => {
                  const graph = path.join(emitConfigDirectory, "tspc-zip-proof-files.json");
                  await writeFile(
                    graph,
                    JSON.stringify({
                      files: [...files].sort(),
                      options: {
                        ...emissionOptions,
                        plugins: plugins ?? [],
                        configFilePath: undefined,
                      },
                    }),
                    { flag: "wx", mode: 0o600 },
                  );
                  const { stdout } = await withCompilerRequest(emitProject, () =>
                    run(
                      patch.runtime,
                      [
                        "-e",
                        verifyTspcDeclarations,
                        patchedLibrary,
                        file,
                        proofBuildInfo,
                        JSON.stringify(declarationTrees.map((root) => path.resolve(root))),
                        graph,
                      ],
                      { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 },
                    ),
                  );
                  if (stdout !== "verified declarations\n")
                    throw new InvalidZipEmitReply("Unverified declaration check reply");
                },
              };
            }
          } catch {
            // Unsupported toolchain or transformer options leave the normal isolated emit intact.
          }
        }
      }
      return { paths, declarationTrees };
    };
    const output: CompilerOutput = {
      freshBuildInfo,
      writePaths: checkWritePaths && !keepsCompilerConfig && !staged ? writePaths : undefined,
    };
    if (requireWritePaths && keepsCompilerConfig) return unavailable("retained-compiler-config");
    if (!staged) return output;
    check = "staged-sdk-config";
    const stagedProject = (await readSdkConfig(staged.options)).tsConfig;
    const compilerConfig = JSON.stringify(stagedProject);
    check = "staged-compiler-options";
    const stagedOptions =
      requireWritePaths || patch
        ? await readOptions(compilerConfig).catch((cause) => unavailable(check, cause))
        : undefined;
    if (requireWritePaths) {
      if (!stagedOptions?.rootDir) return unavailable("staged-root-dir-unavailable");
      if (stagedOptions.generateTrace) return unavailable("staged-compiler-trace");
      await assertSupportedPlugins(stagedOptions.plugins);
    }
    check = "staged-compiler-graph";
    const resolution = await listFiles(stagedProject, stagedOptions, true);
    const { files, packageManifests } = resolution;
    if (!files.length || files.some((file) => pathIsInside(staged.directory, file))) {
      if (requireWritePaths) return unavailable("staged-compiler-graph-unverified");
      return output;
    }
    if (checkWritePaths && !keepsCompilerConfig)
      output.writePaths = () => writePaths(stagedOptions, files, stagedProject);
    output.verifyResolution = async () => {
      const currentConfig = JSON.stringify((await readSdkConfig(staged.options)).tsConfig);
      if (currentConfig !== compilerConfig)
        throw new Error("Compiler resolution changed during type generation");
      const options = requireWritePaths ? await readOptions(currentConfig) : undefined;
      if (
        requireWritePaths &&
        JSON.stringify(options?.plugins ?? []) !== JSON.stringify(stagedOptions?.plugins ?? [])
      )
        throw new Error("Compiler plugins changed during type generation");
      if (requireWritePaths) await assertSupportedPlugins(options?.plugins);
      const currentResolution = await listFiles(stagedProject, options, true);
      if (JSON.stringify(currentResolution) !== JSON.stringify(resolution))
        throw new Error("Compiler resolution changed during type generation");
    };
    let patchInputs: Awaited<ReturnType<typeof tsPatchInputs>>;
    if (patch && stagedOptions) {
      try {
        patchInputs = await measure("inputRuntimeMs", () =>
          tsPatchInputs(patch.manifest, patch.compiler, file, stagedOptions?.plugins),
        );
      } catch {
        // The compiler inputs can still be checked when its transformer configuration is unknown.
      }
      if (patchInputs) {
        const { resolutions, runtimeFilesChanged } = patchInputs;
        output.verifyContents = () =>
          measure("inputRuntimeMs", async () => {
            try {
              // A fresh Node process sees packages added after the first require.resolve.
              await withCompilerRequest(JSON.stringify(resolutions), () =>
                run(
                  patch.runtime,
                  [
                    "-e",
                    `const { createRequire } = require("node:module");
const requests = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
for (const [from, name, entry] of requests) {
  if (createRequire(from).resolve(name) !== entry) process.exit(1);
}`,
                    file,
                  ],
                  { cwd, timeout: 10_000 },
                ),
              );
              if (!(await runtimeFilesChanged())) return;
            } catch (cause) {
              throw new Error("Compiler runtime resolution changed during type generation", {
                cause,
              });
            }
            throw new Error("Compiler runtime resolution changed during type generation");
          });
      }
    }
    const dtsFiles = [dtsEntry, mfRequire.resolve("@module-federation/dts-plugin/core")];
    for (const [req, manifest] of [
      [mfRequire, "@module-federation/dts-plugin/package.json"],
      [sdkRequire, "@module-federation/sdk/package.json"],
    ] as const) {
      try {
        dtsFiles.push(req.resolve(manifest));
      } catch {
        // Some package exports hide the manifest; its resolved entry remains an input.
      }
    }
    const typescriptRuntime = ["tsc.js", "_tsc.js", "typescript.js"]
      .map((name) => path.join(path.dirname(compilerPackage), "lib", name))
      .filter((file) => lstatSync(file, { throwIfNoEntry: false }));
    const fingerprint = () =>
      measure("inputHashMs", () =>
        compilerInputsFingerprint("", {
          config: compilerConfig,
          files: [
            ...new Set([
              compilerPackage,
              executable,
              ...dtsFiles,
              ...typescriptRuntime,
              ...(patchInputs?.files ?? []),
              ...files,
            ]),
          ],
          packageManifests,
        }),
      );
    check = "staged-input-fingerprint";
    const before = await fingerprint();
    const verifyRuntime = output.verifyContents;
    output.verifyContents = async () => {
      await verifyRuntime?.();
      if ((await fingerprint()) !== before)
        throw new Error("Compiler inputs changed during type generation");
    };
    return output;
  } catch (cause) {
    // When staging could not be verified, the caller rejects publication.
    if (
      requireWritePaths &&
      cause instanceof DiagnosticError &&
      cause.details.reason === "parallel-output"
    )
      throw cause;
    return unavailable(check, cause);
  }
}

export async function compilerInputsFingerprint(
  workspaceFingerprint: string,
  inputs: CompilerInputs & { packageManifests?: readonly string[] },
): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify([workspaceFingerprint, inputs.config]));
  // Keep the original framing and file order, and drain pending reads before any fallback.
  const batchSize = 4;
  for (let offset = 0; offset < inputs.files.length; offset += batchSize) {
    const batch = inputs.files.slice(offset, offset + batchSize);
    const digests = await Promise.allSettled(
      batch.map(async (file) =>
        createHash("sha256")
          .update(await readFile(file))
          .digest(),
      ),
    );
    for (const [index, digest] of digests.entries()) {
      if (digest.status === "rejected") throw digest.reason;
      hash.update(JSON.stringify(batch[index])).update(digest.value);
    }
  }
  for (const file of inputs.packageManifests ?? []) {
    // A previously missing package.json can change the module kind or the resolution result.
    const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    hash.update(
      JSON.stringify([
        file,
        bytes === null ? null : createHash("sha256").update(bytes).digest("hex"),
      ]),
    );
  }
  return hash.digest("hex");
}
