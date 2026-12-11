import { lstatSync } from "node:fs";
import path from "node:path";
import { resolveTypesPath } from "../../../entities/federated-types/index.ts";
import { assertTreeInside } from "../../../entities/federated-types/lib/types-tree.ts";
import { configFileStamp } from "../../../shared/lib/config-files-stamp.ts";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import type {
  CompilerMeasurements,
  GenerationRequest,
  GenerationResult,
  MeasureGenerationPhase,
  PublicationGate,
} from "../models/generate.ts";
import type { CompilerInputs, CompilerOutput } from "../models/compiler-inputs.ts";
import { listCacheInputs, rebuildLocalArchive } from "./build-cache.ts";
import {
  parallelCompilerContext,
  parallelOutputError,
  prepareCompilerOutput,
  sdkRetainsTypes,
  usesTsPatch,
} from "./compiler-inputs.ts";
import { stageTypesOutput } from "./generated-zip.ts";
import { rebuildConfigFingerprint } from "./inputs-fingerprint.ts";
import { prepareGeneration } from "./load-project.ts";

export async function generateTypesOnDisk(
  input: GenerationRequest,
  measure: MeasureGenerationPhase,
  compiler: CompilerMeasurements,
  registry?: string,
  publication?: PublicationGate,
  captureDirectory?: string,
  archiveLog?: LogContext,
): Promise<GenerationResult> {
  const readBuildConfig = () =>
    JSON.stringify([configFileStamp(input.configFile), rebuildConfigFingerprint(input)]);
  const buildConfig = readBuildConfig();
  const verifyBuildConfig = () => {
    if (readBuildConfig() !== buildConfig)
      throw new Error("Build configuration changed during type generation");
  };
  const { mfRequire, remote, compilerCwd, zipPath, port, generate } = await measure(
    "prepareMs",
    () => prepareGeneration(input, captureDirectory, registry, archiveLog),
  );
  const local = "workspaceFingerprint" in input;
  const tspc = usesTsPatch(remote);
  let apiDecisionRecorded = false;
  const recordTspcApi: NonNullable<CompilerMeasurements["recordTspcApi"]> = (decision, failure) => {
    if (!tspc || apiDecisionRecorded) return;
    apiDecisionRecorded = true;
    compiler.recordTspcApi?.(decision, failure);
  };
  const parallelCompiler =
    local && input.parallel
      ? await measure(
          "inputsMs",
          () => parallelCompilerContext(mfRequire, remote, input.appDir, compilerCwd),
          "compiler-context",
        ).catch((error) => {
          recordTspcApi("compiler-context-rejected");
          throw error;
        })
      : undefined;
  const exclusiveRetainedTypes =
    local &&
    input.exclusiveSlot &&
    compilerCwd === undefined &&
    parallelCompiler?.cwd === path.resolve(input.appDir) &&
    tspc &&
    (await measure(
      "inputsMs",
      () => sdkRetainsTypes(mfRequire, remote, parallelCompiler),
      "retained-types",
    ));
  const parallel = parallelCompiler !== undefined && !exclusiveRetainedTypes;
  const parallelTspc = parallel && tspc;
  if (!parallel)
    recordTspcApi(exclusiveRetainedTypes ? "exclusive-retained" : "isolated-mode-required");
  if (parallelTspc && !registry) {
    recordTspcApi("preflight-rejected");
    throw parallelOutputError("missing-worker-directory");
  }
  let staged: ReturnType<typeof stageTypesOutput>;
  let output: CompilerOutput | undefined;
  const verifyCompilerInputs = async () => {
    if (output?.verifyResolution)
      await measure("inputsMs", output.verifyResolution, "verify-resolution");
    if (output?.verifyContents) await measure("inputsMs", output.verifyContents, "verify-contents");
  };
  const generateWithChecks = async (cacheInputs?: CompilerInputs) => {
    output = await measure(
      "inputsMs",
      () =>
        prepareCompilerOutput(
          mfRequire,
          remote,
          input.appDir,
          compilerCwd,
          local,
          (readAssets) => {
            if (parallel) resolveTypesPath(input.appDir, zipPath);
            return (staged =
              remote &&
              stageTypesOutput(
                remote,
                zipPath,
                input.appDir,
                readAssets,
                verifyBuildConfig,
                registry,
                publication,
              ));
          },
          measure,
          parallel ? parallelCompiler : undefined,
          parallelTspc && registry && local && input.tsPatchCacheRoot
            ? {
                root: input.tsPatchCacheRoot,
                directory: path.join(registry, "ts-patch"),
                report: compiler.recordTsPatchCache,
              }
            : undefined,
          cacheInputs,
          registry,
          recordTspcApi,
          input.experimentalTspcApi,
        ),
      "prepare-output",
    );
    const unverifiedStage = staged && !output?.verifyResolution;
    if (parallel) {
      let check = "compiler-write-paths";
      try {
        await measure(
          "inputsMs",
          async () => {
            if (unverifiedStage) throw parallelOutputError("staged-publication-unverified");
            if (remote?.afterGenerate) throw parallelOutputError("after-generate-hook");
            if (!output?.writePaths) throw parallelOutputError("compiler-write-paths-unavailable");
            const { paths, declarationTrees } = await output.writePaths();
            check = "output-path";
            for (const file of [zipPath, ...paths]) {
              const resolved = resolveTypesPath(input.appDir, file);
              const stat = lstatSync(resolved, { throwIfNoEntry: false });
              if (stat?.isFile() && stat.nlink > 1)
                throw parallelOutputError("output-file-hard-linked");
            }
            check = "declaration-tree";
            const roots = [
              ...new Set(declarationTrees.map((dir) => resolveTypesPath(input.appDir, dir))),
            ];
            for (const root of roots) {
              if (roots.some((parent) => parent !== root && pathIsInside(parent, root))) continue;
              if (lstatSync(root, { throwIfNoEntry: false }))
                assertTreeInside(root, { rejectHardLinks: true });
            }
          },
          "verify-write-paths",
        );
      } catch (cause) {
        if (cause instanceof DiagnosticError && cause.details.reason === "parallel-output")
          throw cause;
        throw parallelOutputError(check, cause);
      }
    } else if (unverifiedStage) {
      throw new Error("Could not verify compiler inputs for type publication");
    }
    if (parallelTspc) process.env.npm_config_script_shell = "/bin/sh";
    return generate(measure, compiler, output, staged);
  };
  // ts-patch writes backups even with TSP_SKIP_CACHE, and its path transformer probes TMPDIR.
  const isolatedEnv =
    parallelTspc && registry
      ? {
          TMPDIR: registry,
          TSP_CACHE_DIR: path.join(registry, "ts-patch"),
          npm_config_cache: path.join(registry, "npm"),
          npm_config_offline: "true",
          npm_config_yes: "false",
        }
      : {};
  const previousEnv = Object.keys(isolatedEnv).map((key) => [key, process.env[key]] as const);
  if (parallelTspc)
    previousEnv.push(["npm_config_script_shell", process.env.npm_config_script_shell]);
  try {
    Object.assign(process.env, isolatedEnv);
    if (!local) {
      const generated = await generateWithChecks();
      const zip = generated.publish ? await generated.publish(verifyCompilerInputs) : generated;
      return { archive: { ...zip, inputsFingerprint: null, current: false }, port };
    }
    const { inputs, reason, detail } = await measure(
      "inputsMs",
      () => listCacheInputs(mfRequire, remote, input.appDir, compilerCwd, measure),
      "cache-lookup",
    );
    const archive = await rebuildLocalArchive(
      input,
      zipPath,
      inputs,
      () => generateWithChecks(inputs ?? undefined),
      measure,
      reason,
      verifyCompilerInputs,
    );
    if (archive.cacheReason === "compiler-unverified" && detail) archive.cacheDetail = detail;
    return { archive, port };
  } catch (error) {
    recordTspcApi("preflight-rejected");
    throw error;
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const stage = staged;
    if (stage) await measure("stagedCleanupMs", async () => stage.dispose());
  }
}
