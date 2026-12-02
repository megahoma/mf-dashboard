import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import type {
  CompilerInputs,
  CompilerOutput,
  CompilerRemoteOptions,
} from "../models/compiler-inputs.ts";
import type { MeasureGenerationPhase } from "../models/generate.ts";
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
  return { manifest, compiler, runtime };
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
  requireWritePaths = false,
): Promise<CompilerOutput | undefined> {
  const command = splitCompilerCommand(remote?.compilerInstance ?? "tsc");
  if (!remote || !command?.length || remote.afterGenerate || remote.implementation) return;
  const [compiler, ...args] = command;
  if (compiler !== "tsc" && compiler !== "tspc") return;
  if (
    args.length &&
    (args.length !== 2 || args[0] !== "--pretty" || !/^(true|false)$/.test(args[1]))
  )
    return;
  if (compiler === "tsc" && (changesNodeRuntime(process.env.NODE_OPTIONS) || process.env.NODE_PATH))
    return;
  const checkWritePaths =
    local && compiler === "tsc" && !remote.extractRemoteTypes && !remote.extractThirdParty;
  if (requireWritePaths && !checkWritePaths) return;
  // The SDK handles the normal incremental build when it retains the types directory.
  if (local && !checkWritePaths && remote.deleteTypesFolder !== true) return;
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
    const patch =
      compiler === "tspc"
        ? await measure("inputRuntimeMs", () => resolveTsPatch(cwd, appRequire))
        : undefined;
    if (compiler === "tspc" && !patch) return;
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

    // Relative compiler options resolve from the same directory as the SDK's temporary config.
    const directory = path.join(cwd, "node_modules", TEMP_DIR);
    const file = path.join(directory, `mf-dashboard-inputs-${randomUUID()}.json`);
    const config = JSON.stringify(tsConfig);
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
        const { stdout } = await measure("inputCompilerMs", () =>
          run(
            patch?.runtime ?? process.execPath,
            [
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
            },
          ),
        );
        return stdout;
      });
    let effectiveConfig: Promise<SdkTsConfig> | undefined;
    const showConfig = () =>
      (effectiveConfig ??= readCompiler("--showConfig").then(
        (stdout) => JSON.parse(stdout) as SdkTsConfig,
      ));
    const keepsTypes = (remoteOptions?.deleteTypesFolder ?? remote.deleteTypesFolder) === false;
    const keepsCompilerConfig = (remoteOptions?.deleteTsConfig ?? remote.deleteTsConfig) === false;
    const canStage =
      typeof retrieveTypesAssetsInfo === "function" &&
      (remoteOptions?.abortOnError ?? remote.abortOnError) !== false &&
      !keepsTypes &&
      !keepsCompilerConfig;
    const originalOptions =
      canStage || patch || checkWritePaths || keepsTypes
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
    const writePaths = async () => {
      if (!remoteOptions) throw new Error("SDK write paths unavailable");
      const effective = await showConfig();
      if (hasCompilerTransformers(effective.compilerOptions?.plugins))
        throw new Error("Compiler write paths unavailable with transformers");
      const { outDir, declarationDir, tsBuildInfoFile, outFile, incremental, composite } =
        effective.compilerOptions ?? {};
      // An inherited outFile can emit a companion .d.ts outside the declaration tree.
      if (!outDir || outFile) throw new Error("Compiler write paths unavailable");
      const configuredBuildInfo = tsConfig.compilerOptions?.tsBuildInfoFile;
      // --showConfig can report a placeholder when TypeScript infers a build-info path.
      if ((incremental || composite) && (!tsBuildInfoFile?.trim() || !configuredBuildInfo?.trim()))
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
    };
    const output: CompilerOutput = {
      freshBuildInfo,
      writePaths: checkWritePaths && !keepsCompilerConfig ? writePaths : undefined,
    };
    if (!staged) return output;
    const compilerConfig = JSON.stringify(retrieveRemoteConfig(staged.options).tsConfig);
    const resolution = compilerResolution(await readCompiler("--listFilesOnly", compilerConfig));
    const { files, packageManifests } = resolution;
    if (!files.length || files.some((file) => pathIsInside(staged.directory, file))) return output;
    output.verifyResolution = async () => {
      const currentConfig = JSON.stringify(retrieveRemoteConfig(staged.options).tsConfig);
      const currentResolution = compilerResolution(
        await readCompiler("--listFilesOnly", currentConfig),
      );
      if (
        currentConfig !== compilerConfig ||
        JSON.stringify(currentResolution) !== JSON.stringify(resolution)
      )
        throw new Error("Compiler resolution changed during type generation");
    };
    let patchInputs: Awaited<ReturnType<typeof tsPatchInputs>>;
    if (patch) {
      try {
        const effective = JSON.parse(
          await readCompiler("--showConfig", compilerConfig),
        ) as SdkTsConfig;
        patchInputs = await measure("inputRuntimeMs", () =>
          tsPatchInputs(patch.manifest, patch.compiler, file, effective?.compilerOptions?.plugins),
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
    const before = await fingerprint();
    const verifyRuntime = output.verifyContents;
    output.verifyContents = async () => {
      await verifyRuntime?.();
      if ((await fingerprint()) !== before)
        throw new Error("Compiler inputs changed during type generation");
    };
    return output;
  } catch {
    // When staging could not be verified, the caller rejects publication.
    return undefined;
  }
}

export async function compilerInputsFingerprint(
  workspaceFingerprint: string,
  inputs: CompilerInputs & { packageManifests?: readonly string[] },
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
  return hash.digest("hex");
}
