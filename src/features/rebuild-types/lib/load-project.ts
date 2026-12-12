import { existsSync, lstatSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SdkDeclarationCheck } from "../../../entities/federated-types/models/install.ts";
import { errorMessage } from "../../../shared/lib/errors.ts";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import { isRecord } from "../../../shared/lib/record.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { LocatedError, type SourceProblem } from "../../../shared/models/source-problem.ts";
import { captureCompilerProblems } from "./compiler-problems.mts";
import {
  hasSdkDeclarationOverride,
  needsPrivateSdkBuildInfo,
  sdkBuildInfoBypass,
} from "./compiler-inputs.ts";
import { invalidateSdkBuildInfo } from "./sdk-build-info.ts";
import type { StaticConfigValue } from "../../../entities/microfrontend/index.ts";
import { DEFAULT_ENV_MODE, DEFAULT_TYPES_FOLDER } from "../../../shared/config/project.ts";
import {
  cliDefaults,
  MAX_STATIC_DTS_DEPTH,
  MAX_STATIC_DTS_TEXT_LENGTH,
  MAX_STATIC_DTS_VALUES,
  REBUILD_HINT,
} from "../config/generate.ts";
import type {
  CompilerMeasurements,
  DtsApi,
  DtsManagerOptions,
  GenerationInput,
  MeasureGenerationPhase,
  MfOptions,
  PreparedGeneratedZip,
  RsbuildConfigExport,
} from "../models/generate.ts";
import type { CompilerOutput, CompilerRemoteOptions } from "../models/compiler-inputs.ts";
import {
  generatedZip,
  repairCompilerReplay,
  type stageTypesOutput,
  zipRevision,
} from "./generated-zip.ts";

export async function prepareGeneration(
  input: GenerationInput,
  captureDirectory?: string,
  registry?: string,
  archiveLog?: LogContext,
) {
  try {
    return await prepare(input, captureDirectory, registry, archiveLog);
  } catch (error) {
    const message = errorMessage(error);
    const stack = error instanceof Error ? (error.stack ?? "") : "";
    let upstream: SourceProblem | undefined;
    for (const [, name, line, column] of stack.matchAll(
      /^\s+at (?:.*? \()?(.+):(\d+):(\d+)\)?$/gm,
    )) {
      let file: string;
      try {
        file = name.startsWith("file:") ? fileURLToPath(name) : name;
        if (!path.isAbsolute(file) || !statSync(file, { throwIfNoEntry: false })?.isFile())
          continue;
      } catch {
        continue;
      }
      if (file !== input.configFile && file.split(path.sep).includes("node_modules")) continue;
      const problem = { file, line: Number(line), column: Number(column), message };
      const local = [input.appDir, path.dirname(input.configFile)].some((folder) =>
        pathIsInside(folder, file),
      );
      if (file === input.configFile || local) {
        throw new LocatedError(message, [upstream ?? problem], { cause: error });
      }
      // An imported workspace helper can be outside the app folder but above its config in the stack.
      upstream ??= problem;
    }
    throw new LocatedError(
      message,
      [
        {
          file: input.configFile,
          line: 1,
          column: 1,
          message,
        },
      ],
      { cause: error },
    );
  }
}

async function prepare(
  input: GenerationInput,
  captureDirectory?: string,
  registry?: string,
  archiveLog?: LogContext,
) {
  const loaded =
    input.bundler === "rslib"
      ? await loadStaticProject(input)
      : await loadProject(input, captureDirectory);
  const { dts, mfRequire } = loadDts(input.appDir);
  if (!dts.isTSProject(loaded.mf.dts, input.appDir)) {
    throw new Error(
      `Module Federation 2.9.1 did not accept this TypeScript project. ${REBUILD_HINT}`,
    );
  }
  const normalized = dts.normalizeDtsOptions(loaded.mf, input.appDir, cliDefaults);
  if (!normalized) {
    throw new Error(
      `Module Federation 2.9.1 cannot generate federated types for this config. ${REBUILD_HINT}`,
    );
  }
  const configuredDts = typeof loaded.mf.dts === "object" ? loaded.mf.dts : undefined;
  const configured = configuredDts?.generateTypes;
  const overrides = typeof configured === "object" ? configured : undefined;
  const { abortOnError, compileInChildProcess } = cliDefaults.defaultGenerateOptions;
  const { generateTypes } = normalized;
  // The SDK merges the outer DTS options shallowly and applies its own defaults to generateTypes.
  const generate =
    generateTypes === undefined ||
    generateTypes === true ||
    (typeof generateTypes === "object" && generateTypes !== null)
      ? {
          ...(typeof generateTypes === "object" ? generateTypes : undefined),
          abortOnError: overrides?.abortOnError ?? abortOnError,
          compileInChildProcess: overrides?.compileInChildProcess ?? compileInChildProcess,
        }
      : generateTypes;
  const outputDir = loaded.outputDir;
  const dtsManagerOptions = dts.normalizeGenerateTypesOptions({
    context: input.appDir,
    outputDir,
    dtsOptions: { ...normalized, generateTypes: generate },
    pluginOptions: loaded.mf,
  });
  assertCanGenerate(dtsManagerOptions);
  // Resolve the toolchain before the last graph and write-path checks. Do not
  // touch the SDK's cache until a direct emit is actually going to run.
  const buildInfoBypass = sdkBuildInfoBypass(dtsManagerOptions?.remote, input.appDir);
  // The SDK can reuse incremental state. Even with private build info, direct
  // CLI overrides can skip emit, redirect it or change which source wins.
  const remote = dtsManagerOptions.remote;
  const sdkCheck: SdkDeclarationCheck | undefined =
    remote &&
    !remote.implementation &&
    (buildInfoBypass || hasSdkDeclarationOverride(remote.compilerInstance))
      ? {
          entries: sdkDeclarationEntries(
            remote.moduleFederationConfig ?? loaded.mf,
            remote.context ?? input.appDir,
          ),
          compiledTypesFolder: remote.compiledTypesFolder ?? "compiled-types",
        }
      : undefined;
  const privateSdkBuildInfo =
    !buildInfoBypass &&
    (await needsPrivateSdkBuildInfo(
      mfRequire,
      dtsManagerOptions?.remote,
      input.appDir,
      configuredDts?.cwd,
    ));
  const zipPath = path.resolve(
    input.appDir,
    (generate && generate.outputDir) || outputDir,
    `${typesFolderOf(loaded.mf)}.zip`,
  );
  const apiPath = dtsManagerOptions?.remote?.generateAPITypes
    ? zipPath.replace(/\.zip$/, ".d.ts")
    : undefined;
  return {
    port: loaded.port,
    zipPath,
    mfRequire,
    buildInfoBypass,
    remote: dtsManagerOptions?.remote,
    compilerCwd: configuredDts?.cwd,
    generate(
      measure: MeasureGenerationPhase,
      compiler: CompilerMeasurements,
      inputs?: CompilerOutput,
      staged?: ReturnType<typeof stageTypesOutput>,
    ): Promise<PreparedGeneratedZip> {
      const emitConfig = inputs?.emitConfig;
      const runSdk = (options: DtsManagerOptions) => {
        if (emitConfig)
          options = { ...options, remote: { ...options.remote, tsConfigPath: emitConfig.path } };
        const { dtsProfile } = compiler;
        const remote = options.remote;
        const afterGenerate = remote?.afterGenerate;
        const generateFromCore = dtsCoreGenerator(mfRequire, remote);
        const profiled =
          dtsProfile && remote && afterGenerate
            ? {
                ...options,
                remote: {
                  ...remote,
                  afterGenerate(this: unknown, info: unknown) {
                    return dtsProfile.afterGenerate(() =>
                      Reflect.apply(afterGenerate, this, [info]),
                    );
                  },
                },
              }
            : options;
        return measure("compileMs", async () => {
          dtsProfile?.start();
          try {
            if (generateFromCore) await generateFromCore(options);
            else await dts.generateTypesAPI({ dtsManagerOptions: profiled });
          } finally {
            dtsProfile?.finish();
          }
        });
      };
      return captureCompilerProblems(compiler, sdkCheck, async () => {
        if (sdkBuildInfoBypass(dtsManagerOptions?.remote, input.appDir) !== buildInfoBypass)
          throw new Error("Compiler build info configuration changed during type generation");
        if (staged) {
          try {
            await runSdk({ ...dtsManagerOptions, remote: staged.options });
          } catch (error) {
            const sdkRequire = createRequire(mfRequire.resolve("@module-federation/dts-plugin"));
            const { TEMP_DIR } = sdkRequire("@module-federation/sdk") as { TEMP_DIR: string };
            throw staged.repairReplay(
              error,
              path.resolve(
                input.appDir,
                configuredDts?.cwd ?? input.appDir,
                "node_modules",
                TEMP_DIR,
              ),
              emitConfig?.path,
            );
          }
          return measure("zipMs", () =>
            measure("zipPrepareMs", () =>
              staged.preparePublication(measure, input.buildArchiveIndex, archiveLog),
            ),
          );
        }
        const freshBuildInfo = inputs?.freshBuildInfo ?? privateSdkBuildInfo;
        if (apiPath) {
          const stat = lstatSync(apiPath, { throwIfNoEntry: false });
          if (stat?.isFile() && stat.nlink > 1)
            throw new Error(
              `Cannot generate types directly while the published declaration has multiple hard links: ${apiPath}`,
            );
        }
        const before = zipRevision(zipPath);
        // Isolate this emit from the SDK's persistent incremental state.
        const build = freshBuildInfo
          ? mkdtempSync(path.join(registry ?? tmpdir(), "mf-build-info-"))
          : undefined;
        try {
          const options = build
            ? {
                ...dtsManagerOptions,
                remote: {
                  ...dtsManagerOptions?.remote,
                  compilerInstance: `${dtsManagerOptions?.remote?.compilerInstance ?? "tsc"} --tsBuildInfoFile ${JSON.stringify(path.join(build, "compiler.tsbuildinfo"))}`,
                },
              }
            : dtsManagerOptions;
          // sdkBuildInfoBypass verified the SDK context again before this emit.
          if (privateSdkBuildInfo) invalidateSdkBuildInfo(path.resolve(input.appDir));
          await runSdk(options);
        } catch (error) {
          if (emitConfig)
            throw repairCompilerReplay(
              error,
              emitConfig.compilerDirectory,
              emitConfig.path,
              emitConfig.original,
              false,
            );
          throw error;
        } finally {
          if (build) rmSync(build, { recursive: true, force: true });
        }
        return measure("zipMs", () =>
          measure("zipPrepareMs", () =>
            generatedZip(
              zipPath,
              before,
              input.appDir,
              input.buildArchiveIndex,
              archiveLog,
              sdkCheck,
            ),
          ),
        );
      });
    },
  };
}

export function assertCanGenerate(dtsManagerOptions: unknown): asserts dtsManagerOptions {
  if (!dtsManagerOptions) {
    throw new Error(
      `Module Federation 2.9.1 cannot generate federated types for this config. ${REBUILD_HINT}`,
    );
  }
}

async function loadStaticProject(input: GenerationInput) {
  const { readRslibEnv, readStaticConfigFile } =
    await import("../../../entities/microfrontend/index.ts");
  const { appDir, configFile, envMode, name, allowLocalEnv = true } = input;
  const env = input.env ?? (allowLocalEnv ? readRslibEnv(appDir, envMode) : {});
  const candidate = readStaticConfigFile(
    configFile,
    env,
    { appDir, bundler: "rslib", mode: envMode },
    allowLocalEnv,
    input.configDirectory,
  );
  if (candidate?.app?.name !== name || !candidate.federationOptions)
    throw new Error(
      `Could not resolve the Rslib MF profile for ${name} in ${configFile}. ${REBUILD_HINT}`,
    );
  const { dts, exposes, remotes } = candidate.federationOptions;
  const staticData = staticDataReader(configFile);
  const resolvedDts = staticData(dts, "Module Federation.dts") as MfOptions["dts"];
  const generate = typeof resolvedDts === "object" ? resolvedDts?.generateTypes : undefined;
  const dtsOutputDir = typeof generate === "object" ? generate?.outputDir : undefined;
  const outputDir =
    candidate.outputDir ?? (typeof dtsOutputDir === "string" && dtsOutputDir ? dtsOutputDir : null);
  if (outputDir === null)
    throw new Error(`Could not resolve output.distPath in ${configFile}. ${REBUILD_HINT}`);
  const mf = {
    name,
    dts: resolvedDts,
    ...(typeof generate === "object" &&
      generate?.extractRemoteTypes && {
        remotes: staticData(remotes, "Module Federation.remotes"),
      }),
    exposes: staticData(exposes, "Module Federation.exposes"),
  } as MfOptions;
  Object.assign(process.env, { NODE_ENV: DEFAULT_ENV_MODE, ...env });
  return { mf, port: candidate.port, outputDir };
}

type StaticData =
  string | number | boolean | null | undefined | StaticData[] | { [key: string]: StaticData };

function staticDataReader(file: string) {
  let remainingValues = MAX_STATIC_DTS_VALUES;
  let remainingText = MAX_STATIC_DTS_TEXT_LENGTH;
  const limitError = () =>
    new Error(
      `Static Module Federation options exceed the DTS conversion limit in ${file}. ${REBUILD_HINT}`,
    );

  // The SDK can serialize shared values once per reference, so charge every visit.
  return function staticData(value: StaticConfigValue, field: string, depth = 0): StaticData {
    if (--remainingValues < 0 || depth > MAX_STATIC_DTS_DEPTH) throw limitError();
    if (typeof value === "string") {
      if ((remainingText -= value.length) < 0) throw limitError();
      return value;
    }
    if (value == null || typeof value === "boolean" || typeof value === "number") return value;
    if (Array.isArray(value)) {
      if (value.length > remainingValues) throw limitError();
      return value.map((item, index) => staticData(item, `${field}[${index}]`, depth + 1));
    }
    if (typeof value === "object" && Object.getOwnPropertySymbols(value).length === 0) {
      const record = value as Record<string, StaticConfigValue>;
      const fields: [string, StaticData][] = [];
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        if ((remainingText -= key.length) < 0) throw limitError();
        fields.push([key, staticData(record[key], `${field}.${key}`, depth + 1)]);
      }
      return Object.fromEntries(fields);
    }
    throw new Error(`Could not resolve ${field} statically in ${file}. ${REBUILD_HINT}`);
  };
}

async function loadProject(
  { appDir, configFile, name, envMode }: GenerationInput,
  captureDirectory?: string,
) {
  const appRequire = createRequire(path.join(appDir, "package.json"));
  let enhancedEntry: string;
  let cliEntry: string;
  try {
    enhancedEntry = appRequire.resolve("@module-federation/enhanced");
    cliEntry = createRequire(enhancedEntry).resolve("@module-federation/cli");
  } catch (error) {
    throw new Error(
      `Module Federation is not installed in ${appDir} (${error instanceof Error ? error.message : error}). ${REBUILD_HINT}`,
      { cause: error },
    );
  }
  const { createJiti } = createRequire(cliEntry)("jiti") as {
    createJiti: (id: string, options: Record<string, unknown>) => (id: string) => unknown;
  };
  const dir = captureDirectory ?? mkdtempSync(path.join(tmpdir(), "mf-capture-"));
  const state = globalThis as { __mfCapturedPlugins?: Map<unknown, MfOptions> };
  const previous = state.__mfCapturedPlugins;
  const captured = new Map<unknown, MfOptions>();
  state.__mfCapturedPlugins = captured;
  try {
    const capturePath = writeCapturePlugin(dir);
    const jiti = createJiti(configFile, {
      interopDefault: true,
      sourceMaps: true,
      fsCache: false,
      moduleCache: false,
      alias: { "@module-federation/rsbuild-plugin": capturePath },
    });
    const loaded = jiti(configFile) as
      (RsbuildConfigExport & { default?: RsbuildConfigExport }) | null;
    const exported = loaded?.default ?? loaded;
    const config =
      typeof exported === "function"
        ? await exported({ command: "build", env: process.env.NODE_ENV ?? "production", envMode })
        : exported;
    const plugins = config?.plugins;
    let mf = captured.get(config);
    if (Array.isArray(plugins)) {
      mf = plugins.map((plugin) => captured.get(plugin)).find((options) => options?.name === name);
    } else if (!mf && !Object.hasOwn(config ?? {}, "plugins") && captured.size === 1) {
      // Discovery also accepts a single top-level plugin call without a plugins list.
      mf = captured.values().next().value;
    }
    if (mf?.name !== name)
      throw new Error(
        `could not read Module Federation options for ${name} from ${configFile}. ${REBUILD_HINT}`,
      );
    const port =
      typeof config?.server?.port === "number"
        ? config.server.port
        : typeof config?.devServer?.port === "number"
          ? config.devServer.port
          : null;
    const outputDir = config?.output?.distPath?.root || "dist";
    return { mf, port, outputDir };
  } finally {
    state.__mfCapturedPlugins = previous;
    if (!captureDirectory) rmSync(dir, { recursive: true, force: true });
  }
}

function writeCapturePlugin(dir: string): string {
  const capturePath = path.join(dir, "capture-mf-plugin.cjs");
  writeFileSync(
    capturePath,
    `
exports.pluginModuleFederation = function pluginModuleFederation(options) {
  const plugin = { name: "capture-mf", setup() {} };
  globalThis.__mfCapturedPlugins.set(plugin, options);
  return plugin;
};
exports.ModuleFederationPlugin = exports.pluginModuleFederation;
exports.createModuleFederationConfig = (options) => options;
`,
  );
  return capturePath;
}

function loadDts(appDir: string) {
  const appRequire = createRequire(path.join(appDir, "package.json"));
  const enhancedEntry = appRequire.resolve("@module-federation/enhanced");
  const mfRequire = createRequire(enhancedEntry);
  const dts = mfRequire("@module-federation/dts-plugin") as Partial<DtsApi>;
  if (
    typeof dts.generateTypesAPI !== "function" ||
    typeof dts.normalizeDtsOptions !== "function" ||
    typeof dts.normalizeGenerateTypesOptions !== "function" ||
    typeof dts.isTSProject !== "function"
  ) {
    throw new Error(`Module Federation 2.9.1 dts API cannot generate types. ${REBUILD_HINT}`);
  }
  return { dts: dts as DtsApi, mfRequire };
}

function dtsCoreGenerator(mfRequire: NodeJS.Require, remote?: CompilerRemoteOptions) {
  if (!remote || remote.afterGenerate || remote.implementation) return;
  type Generate = (options: DtsManagerOptions) => Promise<void>;
  try {
    // The high-level SDK resolves the project again to compute the arguments for afterGenerate.
    const core = mfRequire("@module-federation/dts-plugin/core") as {
      generateTypes?: Generate;
      generateTypesInChildProcess?: Generate;
    } | null;
    const generate = remote.compileInChildProcess
      ? core?.generateTypesInChildProcess
      : core?.generateTypes;
    return typeof generate === "function" ? generate : undefined;
  } catch {
    // Older SDKs can still provide the high-level entry point.
  }
}

// Match the SDK's resolution order. A file such as guide.mdx.ts wins over
// guide.mdx/index.ts, and both are considered before excluding Markdown.
function sdkExposeSource(context: string, request: string): string | undefined {
  const extensions = [".ts", ".tsx", ".vue", ".svelte", ".js", ".jsx"];
  if (extensions.includes(path.extname(request))) return path.resolve(context, request);
  for (const base of [request, path.join(request, "index")]) {
    for (const ext of extensions) {
      // Resolve after appending the extension: "./panel/" must not pick panel.ts.
      const file = path.resolve(context, base + ext);
      if (existsSync(file)) return file;
    }
  }
  return /\.mdx?$/.test(request) ? undefined : path.resolve(context, request);
}

function sdkDeclarationEntries(config: unknown, context: string): SdkDeclarationCheck["entries"] {
  // The SDK accepts an object or an array of names and expose maps.
  if (!isRecord(config)) return [];
  const { exposes } = config;
  const items: unknown[] = Array.isArray(exposes) ? exposes : [exposes];
  const sources = new Map<string, unknown>();
  for (const item of items) {
    if (typeof item === "string") sources.set(item, item);
    else if (isRecord(item)) {
      for (const [key, value] of Object.entries(item)) sources.set(key, value);
    }
  }
  const entries: SdkDeclarationCheck["entries"][number][] = [];
  for (const [key, value] of sources) {
    const request = isRecord(value) ? value.import : value;
    const first = Array.isArray(request) ? request[0] : request;
    const source = typeof first === "string" ? sdkExposeSource(context, first) : undefined;
    if (typeof first === "string" && !source) continue;
    entries.push({ name: `${key === "." ? "index" : key}.d.ts`, source });
  }
  return entries;
}

function typesFolderOf(mf: MfOptions): string {
  const generate = typeof mf.dts === "object" ? mf.dts?.generateTypes : undefined;
  if (
    generate &&
    typeof generate === "object" &&
    typeof generate.typesFolder === "string" &&
    generate.typesFolder !== ""
  ) {
    return generate.typesFolder;
  }
  return DEFAULT_TYPES_FOLDER;
}
