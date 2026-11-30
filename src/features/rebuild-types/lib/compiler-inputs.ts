import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { access, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import {
  compilerReadsUnchanged,
  compilerTracePreload,
  COMPILER_TRACE_ENV,
  isCompilerTrace,
  MAX_COMPILER_TRACE_BYTES,
  mergeCompilerReads,
  sourceMapSupportReads,
  type CompilerRead,
} from "../compiler-discovery.mts";
import type {
  CacheUnavailable,
  CompilerDiscovery,
  CompilerInputDiscovery,
  CompilerInputs,
  CompilerOutput,
  CompilerRemoteOptions,
} from "../models/compiler-inputs.ts";
import { GENERATION_REGISTRY_ENV } from "../models/generate.ts";
import type { stageTypesOutput } from "./generated-zip.ts";

const run = promisify(execFile);

type SdkTsConfig = {
  compilerOptions?: {
    outDir?: string;
    declarationDir?: string;
    tsBuildInfoFile?: string | null;
    outFile?: string;
    incremental?: boolean;
    composite?: boolean;
    declarationMap?: boolean;
    plugins?: unknown;
  };
};

const pathTransformer = "typescript-transform-paths";
// SHA-256 from the npm TypeScript release tarballs. Other builds still run both compiler probes.
const stockCompilerEngineHashes = new Map([
  ["5.9.2", "a040f97c9d0223f64c8ebc380c5e48eb7945f1142f7c1dc9c3ec4acdb6c1c613"],
  ["5.9.3", "e8f349eabd48486bdb2bf9dc1a00c89d58297270c54b745838879e2859194419"],
]);

type PackageManifest = {
  name?: string;
  version?: string;
  bin?: string | string[] | Record<string, string>;
  directories?: { bin?: string };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

async function packageManifest(file: string): Promise<PackageManifest> {
  return JSON.parse(await readFile(file, "utf8")) as PackageManifest;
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

async function resolveTsPatch(cwd: string, appRequire: NodeJS.Require) {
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
  // npm exec may select a project bin before checking its node_modules launchers.
  const cwdReal = realpathSync.native(cwd);
  const inspected = new Set<string>();
  const localBins = new Map<string, string>();
  for (let directory = cwdReal; ; directory = path.dirname(directory)) {
    const project = path.join(directory, "package.json");
    if (lstatSync(project, { throwIfNoEntry: false })) {
      if (declaresTspc(await packageManifest(project))) return;
      inspected.add(project);
    }
    const launcher = path.join(directory, "node_modules", ".bin", "tspc");
    if (lstatSync(launcher, { throwIfNoEntry: false })) {
      if (realpathSync.native(launcher) !== compiler) return;
      localBins.set(directory, realpathSync.native(path.dirname(launcher)));
    }
    if (path.dirname(directory) === directory) break;
  }
  // Ask npm to resolve its script PATH without executing tspc or installing a package.
  const { stdout } = await run(
    "npx",
    [
      "--offline",
      "--no",
      "--silent",
      "--logs-max=0",
      "--call",
      'pwd -P && command -v tspc && command -v node && printf "%s\\n" "$npm_config_local_prefix" "$npm_package_json" "$NODE_OPTIONS" "$npm_config_global" "$npm_config_location" end',
    ],
    { cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 },
  );
  const reply = stdout.trimEnd().split(/\r?\n/);
  const [runPath, launcher, node, prefix, npmManifest, nodeOptions, npmGlobal, npmLocation, end] =
    reply;
  if (
    reply.length !== 9 ||
    end !== "end" ||
    runPath !== cwdReal ||
    changesNodeRuntime(nodeOptions) ||
    (npmGlobal && npmGlobal !== "false") ||
    npmLocation === "global" ||
    !path.isAbsolute(node ?? "") ||
    !path.isAbsolute(prefix ?? "") ||
    !path.isAbsolute(launcher ?? "") ||
    path.basename(launcher) !== "tspc" ||
    realpathSync.native(launcher) !== compiler
  )
    return;
  const realPrefix = realpathSync.native(prefix);
  const binDir = realpathSync.native(path.dirname(launcher));
  const bins = [...localBins.values()];
  if (
    !pathIsInside(realPrefix, cwdReal) ||
    !bins.includes(binDir) ||
    ![...localBins.keys()].some((project) => pathIsInside(project, realPrefix))
  )
    return;
  for (const project of [prefix && path.join(prefix, "package.json"), npmManifest]) {
    if (
      project &&
      !inspected.has(project) &&
      lstatSync(project, { throwIfNoEntry: false }) &&
      declaresTspc(await packageManifest(project))
    )
      return;
  }
  const runtime = realpathSync.native(node);
  // Unlike npx --call, npx tspc can prepend its selected launcher directory to PATH.
  for (const bin of bins) {
    const candidate = path.join(bin, "node");
    if (
      lstatSync(candidate, { throwIfNoEntry: false }) &&
      realpathSync.native(candidate) !== runtime
    )
      return;
  }
  const { ino, mtimeNs, size } = statSync(runtime, { bigint: true });
  return { manifest, compiler, runtime, runtimeStamp: `${ino}:${mtimeNs}:${size}` };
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
  await runtimePackageInputs(patchManifest, patchManifest, resolve, packages);
  if (plugins !== undefined) {
    if (!Array.isArray(plugins)) return;
    for (const plugin of plugins) {
      if (
        plugin?.transform !== pathTransformer ||
        plugin.customTransformers ||
        plugin.transformProgram ||
        plugin.resolvePathAliases ||
        plugin.tsConfig ||
        plugin.import
      )
        return;
    }
    if (plugins.length) {
      const entry = resolve(config, pathTransformer);
      const file = path.join(path.dirname(path.dirname(entry)), "package.json");
      const manifest = await packageManifest(file);
      if (manifest.name !== pathTransformer || !manifest.version?.startsWith("3.")) return;
      if (resolve(entry, "typescript") !== library) return;
      await runtimePackageInputs(file, entry, resolve, packages);
    }
  }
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
    dependencies: [...packages],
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

export async function listCompilerInputs(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
  configuredCwd: string | undefined,
  hasDeclaredInputs = false,
  outputOnly = false,
  prepareStage?: (
    readAssets: (options: CompilerRemoteOptions) => { apiTypesPath: string; zipTypesPath: string },
  ) => ReturnType<typeof stageTypesOutput>,
  reuse?: { registry: string; workspaceFingerprint: string; previous?: CompilerDiscovery },
): Promise<CompilerInputDiscovery> {
  const command = splitCompilerCommand(remote?.compilerInstance ?? "tsc");
  if (!remote || !command?.length) return { reason: "compiler-unverified" };
  const [compiler, ...args] = command;
  const extractsTypes = Boolean(remote?.extractRemoteTypes || remote?.extractThirdParty);
  if (remote.afterGenerate) return { reason: "after-generate-hook" };
  if (compiler !== "tsc" && compiler !== "tspc")
    return { reason: "compiler-unverified", allowDeclaredOnly: true };
  if (
    args.length &&
    (args.length !== 2 || args[0] !== "--pretty" || !/^(true|false)$/.test(args[1]))
  )
    return { reason: "compiler-unverified" };
  if (remote.implementation) return { reason: "compiler-unverified", allowDeclaredOnly: true };
  if (compiler === "tsc" && (changesNodeRuntime(process.env.NODE_OPTIONS) || process.env.NODE_PATH))
    return { reason: "compiler-unverified" };
  try {
    const { retrieveRemoteConfig, retrieveMfTypesPath, retrieveTypesAssetsInfo } = mfRequire(
      "@module-federation/dts-plugin/core",
    ) as {
      retrieveRemoteConfig(options: CompilerRemoteOptions): {
        tsConfig: SdkTsConfig;
        mapComponentsToExpose: Record<string, string>;
        remoteOptions?: CompilerRemoteOptions;
      };
      retrieveMfTypesPath(config: SdkTsConfig, options: CompilerRemoteOptions): string;
      retrieveTypesAssetsInfo(options: CompilerRemoteOptions): {
        apiTypesPath: string;
        zipTypesPath: string;
      };
    };
    const { tsConfig, mapComponentsToExpose, remoteOptions } = retrieveRemoteConfig(remote);
    const dtsEntry = mfRequire.resolve("@module-federation/dts-plugin");
    const sdkRequire = createRequire(dtsEntry);
    const { TEMP_DIR } = sdkRequire("@module-federation/sdk") as { TEMP_DIR: string };
    const cwd = path.resolve(appDir, configuredCwd ?? remote.context ?? appDir);
    const appRequire = createRequire(path.join(cwd, "package.json"));
    const patch = compiler === "tspc" ? await resolveTsPatch(cwd, appRequire) : undefined;
    if (compiler === "tspc" && !patch) return { reason: "compiler-unverified" };
    const compilerRequire = patch ? createRequire(patch.compiler) : appRequire;
    const compilerPackage = compilerRequire.resolve(
      "typescript/package.json",
      patch
        ? undefined
        : {
            paths: [cwd, appDir],
          },
    );
    const manifest = await readFile(compilerPackage, "utf8");
    const { bin, name: compilerName, version } = JSON.parse(manifest) as PackageManifest;
    const executable =
      patch?.compiler ??
      path.resolve(
        path.dirname(compilerPackage),
        typeof bin === "string" ? bin : (!Array.isArray(bin) && bin?.tsc) || "./bin/tsc",
      );

    // Relative compiler options resolve from the same directory as the SDK's temporary config.
    const directory = path.join(cwd, "node_modules", TEMP_DIR);
    const file = path.join(directory, `mf-dashboard-inputs-${randomUUID()}.json`);
    const config = JSON.stringify(tsConfig);
    const keepsTypes = (remoteOptions?.deleteTypesFolder ?? remote.deleteTypesFolder) === false;
    const keepsCompilerConfig = (remoteOptions?.deleteTsConfig ?? remote.deleteTsConfig) === false;
    const compilerDir = path.dirname(compilerPackage);
    const engineHash = version ? stockCompilerEngineHashes.get(version) : undefined;
    const stockRuntime: CompilerRead[] = engineHash
      ? [
          [
            "file",
            path.join(compilerDir, "bin/tsc"),
            "8d5fa5bd883fec0979fc2004f1fe1d99aef40570155d550eadc0b03b55513bf0",
          ],
          [
            "file",
            path.join(compilerDir, "lib/tsc.js"),
            "2cffde0b8c6760dfb0b5b0382bbb7e00ba6a8b2d981b9205b256a700a481d983",
          ],
          ["file", path.join(compilerDir, "lib/_tsc.js"), engineHash],
        ]
      : [];
    // The direct SDK path keeps the project paths stable between invocations.
    const observe =
      reuse &&
      keepsTypes &&
      !keepsCompilerConfig &&
      !patch &&
      !extractsTypes &&
      !hasDeclaredInputs &&
      compilerName === "typescript" &&
      stockRuntime.length > 0 &&
      executable === stockRuntime[0]![1];
    const helperReads = observe
      ? sourceMapSupportReads(path.join(compilerDir, "lib/_tsc.js"), cwd)
      : undefined;
    // A nested package scope can change how the stock CLI loads modules.
    const runtimeReads: CompilerRead[] | undefined = helperReads && [
      ...helperReads,
      ["exists", path.join(compilerDir, "bin/package.json"), "false"],
      ["exists", path.join(compilerDir, "lib/package.json"), "false"],
    ];
    const key =
      observe && runtimeReads && compilerReadsUnchanged(runtimeReads)
        ? createHash("sha256")
            .update(
              JSON.stringify([
                reuse.workspaceFingerprint,
                config,
                command,
                cwd,
                directory,
                compilerPackage,
                manifest,
                runtimeReads,
                process.execPath,
                process.version,
                Object.entries(process.env)
                  .filter(([name]) => name !== GENERATION_REGISTRY_ENV)
                  .sort(),
              ]),
            )
            .digest("hex")
        : undefined;
    const candidate = reuse?.previous;
    const previous =
      key && candidate?.key === key && compilerReadsUnchanged(candidate.reads)
        ? candidate
        : undefined;
    const recordCompiler = key && !previous && compilerReadsUnchanged(stockRuntime);
    const traces = new Map<string, CompilerRead[]>();
    let shownConfig: string | undefined;
    const withCompilerRequest = async <T>(contents: string, read: () => Promise<T>) => {
      await mkdir(directory, { recursive: true });
      await writeFile(file, contents, { flag: "wx" });
      try {
        return await read();
      } finally {
        await rm(file, { force: true });
      }
    };
    const readCompiler = (option: "--listFilesOnly" | "--showConfig", project = config) =>
      withCompilerRequest(project, async () => {
        let trace =
          recordCompiler && reuse ? path.join(reuse.registry, `${option}.json`) : undefined;
        const invoke = async (record?: string) =>
          run(
            patch?.runtime ?? process.execPath,
            [
              ...(record ? ["--import", compilerTracePreload] : []),
              executable,
              ...args,
              option,
              ...(option === "--listFilesOnly" ? ["--traceResolution"] : []),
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
              ...(patch && { env: { ...process.env, TSP_SKIP_CACHE: "true" } }),
              ...(record && { env: { ...process.env, [COMPILER_TRACE_ENV]: record } }),
            },
          );
        const { stdout } = trace
          ? await invoke(trace).catch((error: NodeJS.ErrnoException & { signal?: string }) => {
              if (error.signal || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
              trace = undefined;
              return invoke();
            })
          : await invoke();
        if (trace) {
          try {
            const evidence = await readFile(trace);
            if (evidence.length <= MAX_COMPILER_TRACE_BYTES) {
              const reads: unknown = JSON.parse(evidence.toString());
              if (isCompilerTrace(reads)) traces.set(option, reads);
            }
          } catch {
            // The full compiler result still works without a trace.
          }
        }
        if (option === "--showConfig") shownConfig = stdout;
        return stdout;
      });
    let effectiveConfig: Promise<SdkTsConfig> | undefined;
    const showConfig = () =>
      (effectiveConfig ??= (
        previous ? Promise.resolve(previous.shownConfig) : readCompiler("--showConfig")
      ).then((stdout) => JSON.parse(stdout) as SdkTsConfig));
    const canStage =
      prepareStage &&
      typeof retrieveTypesAssetsInfo === "function" &&
      (remoteOptions?.abortOnError ?? remote.abortOnError) !== false &&
      !keepsTypes &&
      !keepsCompilerConfig;
    const originalOptions =
      canStage || patch || !outputOnly || keepsTypes
        ? (await showConfig().catch(() => undefined))?.compilerOptions
        : undefined;
    const incremental =
      originalOptions?.incremental === true || originalOptions?.composite === true;
    const staged =
      canStage && !originalOptions?.outFile && !originalOptions?.declarationMap && incremental
        ? prepareStage(retrieveTypesAssetsInfo)
        : undefined;
    const freshBuildInfo =
      incremental &&
      !staged &&
      (Boolean(patch) || keepsTypes || originalOptions?.declarationMap === true);
    const bypass = keepsCompilerConfig
      ? "retained-compiler-config"
      : extractsTypes && !hasDeclaredInputs
        ? "extraction-unverified"
        : outputOnly
          ? "compiler-unverified"
          : undefined;
    if (bypass && !staged) return { reason: bypass, output: { freshBuildInfo } };
    const stagedConfig = staged ? retrieveRemoteConfig(staged.options) : undefined;
    const compilerConfig = stagedConfig ? JSON.stringify(stagedConfig.tsConfig) : config;
    const resolution =
      previous?.resolution ??
      compilerResolution(await readCompiler("--listFilesOnly", compilerConfig));
    const { files, packageManifests } = resolution;
    if (!files.length || (staged && files.some((file) => pathIsInside(staged.directory, file))))
      return { reason: "compiler-unverified", output: { freshBuildInfo } };
    const output: CompilerOutput = {
      freshBuildInfo,
      verifyResolution: staged
        ? async () => {
            const currentConfig = JSON.stringify(retrieveRemoteConfig(staged.options).tsConfig);
            const currentResolution = compilerResolution(
              await readCompiler("--listFilesOnly", currentConfig),
            );
            if (
              currentConfig !== compilerConfig ||
              JSON.stringify(currentResolution) !== JSON.stringify(resolution)
            )
              throw new Error("Compiler resolution changed during type generation");
          }
        : undefined,
    };
    const withoutCache = async (
      reason: CacheUnavailable,
      runtimeFiles: readonly string[] = [],
    ): Promise<CompilerInputDiscovery> => {
      if (!staged) return { reason, output };
      const fingerprint = () =>
        compilerInputsFingerprint("", {
          config: compilerConfig,
          files: [...new Set([...files, ...runtimeFiles])],
          packageManifests,
        });
      const before = await fingerprint();
      return {
        reason,
        output: {
          ...output,
          async verifyContents() {
            await output.verifyContents?.();
            if ((await fingerprint()) !== before)
              throw new Error("Compiler inputs changed during type generation");
          },
        },
      };
    };
    let effective: SdkTsConfig | undefined;
    let patchInputs: Awaited<ReturnType<typeof tsPatchInputs>>;
    if (patch) {
      try {
        effective = staged
          ? (JSON.parse(await readCompiler("--showConfig", compilerConfig)) as SdkTsConfig)
          : await showConfig();
        patchInputs = await tsPatchInputs(
          patch.manifest,
          patch.compiler,
          file,
          effective?.compilerOptions?.plugins,
        );
      } catch {
        return withoutCache("transformer-unverified");
      }
      if (!patchInputs) return withoutCache("transformer-unverified");
      if (staged) {
        const { resolutions, runtimeFilesChanged } = patchInputs;
        output.verifyContents = async () => {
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
        };
      }
    }
    if (bypass) return withoutCache(bypass, patchInputs?.files);
    const retainedTypesPath =
      keepsTypes && typeof retrieveMfTypesPath === "function"
        ? retrieveMfTypesPath(tsConfig, remoteOptions ?? remote)
        : undefined;
    if (keepsTypes && (!retainedTypesPath || !path.isAbsolute(retainedTypesPath)))
      return withoutCache("compiler-unverified");
    if (!patch) {
      if (!originalOptions) return withoutCache("compiler-unverified");
      const { plugins } = originalOptions;
      // An installed patch can load transformers even when invoked as tsc.
      if (
        plugins !== undefined &&
        (!Array.isArray(plugins) ||
          plugins.some(
            (plugin) =>
              !plugin ||
              typeof plugin.name !== "string" ||
              plugin.transform !== undefined ||
              plugin.customTransformers,
          ))
      )
        return withoutCache("transformer-unverified");
    }
    const normalize = (value: unknown) => {
      const json = JSON.stringify(value);
      return staged && json
        ? json
            .replaceAll(path.basename(staged.directory), ".mf-stage")
            .replaceAll(path.basename(path.dirname(staged.options.tsConfigPath)), ".mf-work")
        : json;
    };
    const identity = [
      "isolated-output-v3",
      command,
      cwd,
      directory,
      normalize(stagedConfig?.tsConfig ?? tsConfig),
      stagedConfig?.mapComponentsToExpose ?? mapComponentsToExpose,
      remote.generateAPITypes,
      retainedTypesPath,
    ];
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
    // ts-patch and the package manager can write shared caches outside the application.
    if (patch && patchInputs)
      return {
        inputs: {
          config: JSON.stringify([
            ...identity,
            normalize(effective),
            patchInputs.dependencies,
            patch.runtime,
            patch.runtimeStamp,
          ]),
          files: [
            ...new Set([compilerPackage, executable, ...dtsFiles, ...patchInputs.files, ...files]),
          ],
          packageManifests,
          retainedTypesPath,
          ...output,
        },
      };
    const typescriptRuntime = ["tsc.js", "_tsc.js", "typescript.js"]
      .map((name) => path.join(compilerDir, "lib", name))
      .filter((file) => lstatSync(file, { throwIfNoEntry: false }));
    const reads =
      traces.size === 2 && runtimeReads
        ? mergeCompilerReads([runtimeReads, ...traces.values()])
        : undefined;
    const tracedFiles = new Map(
      reads?.filter(([operation]) => operation === "file").map(([, file, hash]) => [file, hash]),
    );
    const discovery =
      previous ??
      (key &&
      shownConfig &&
      reads &&
      stockRuntime.every(([, file, hash]) => tracedFiles.get(file) === hash) &&
      files.every((source) => tracedFiles.has(source)) &&
      Buffer.byteLength(JSON.stringify([shownConfig, resolution, reads])) <=
        MAX_COMPILER_TRACE_BYTES
        ? { key, shownConfig, resolution, reads }
        : undefined);
    return {
      inputs: {
        config: JSON.stringify([...identity, process.execPath, process.version, process.execArgv]),
        files: [
          ...new Set([compilerPackage, executable, ...dtsFiles, ...typescriptRuntime, ...files]),
        ],
        packageManifests,
        retainedTypesPath,
        discovery,
        ...output,
        writePaths: extractsTypes
          ? undefined
          : async () => {
              if (!remoteOptions) throw new Error("SDK write paths unavailable");
              const effective = await showConfig();
              const { outDir, declarationDir, tsBuildInfoFile, outFile, incremental, composite } =
                effective.compilerOptions ?? {};
              // An inherited outFile can emit a companion .d.ts outside the declaration tree.
              if (!outDir || outFile) throw new Error("Compiler write paths unavailable");
              const configuredBuildInfo = tsConfig.compilerOptions?.tsBuildInfoFile;
              // --showConfig can report a placeholder when TypeScript infers a build-info path.
              if (
                (incremental || composite) &&
                (!tsBuildInfoFile?.trim() || !configuredBuildInfo?.trim())
              )
                throw new Error("Compiler build-info path unavailable");
              const typesPath = retrieveMfTypesPath(tsConfig, remoteOptions);
              const { apiTypesPath, zipTypesPath } = retrieveTypesAssetsInfo(remote);
              const sdkPaths = remoteOptions.generateAPITypes
                ? [zipTypesPath, apiTypesPath]
                : [zipTypesPath];
              if (![typesPath, ...sdkPaths].every(path.isAbsolute))
                throw new Error("SDK write paths unavailable");
              const entries = Object.keys(mapComponentsToExpose).map((expose) =>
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
              return { paths, declarationTrees };
            },
      },
    };
  } catch {
    // The generator can still run when its compiler cannot supply complete evidence.
    return { reason: "compiler-unverified" };
  }
}

export async function compilerInputsFingerprint(
  workspaceFingerprint: string,
  inputs: CompilerInputs,
): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify([workspaceFingerprint, inputs.config]));
  for (const file of inputs.files) {
    const content = createHash("sha256")
      .update(await readFile(file))
      .digest();
    hash.update(JSON.stringify(file)).update(content);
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
  if (inputs.declaredFiles) {
    for (const file of inputs.declaredFiles) {
      const target = await realpath(file);
      if (!(await stat(target)).isFile()) throw new Error("Invalid declared cache input");
      hash.update(JSON.stringify([file, target]));
      hash.update(
        createHash("sha256")
          .update(await readFile(target))
          .digest(),
      );
    }
  }
  if (inputs.env) hash.update(JSON.stringify(inputs.env.map((name) => [name, process.env[name]])));
  return hash.digest("hex");
}
