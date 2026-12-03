import { lstatSync } from "node:fs";
import { resolveTypesPath } from "../../../entities/federated-types/index.ts";
import { assertTreeInside } from "../../../entities/federated-types/lib/types-tree.ts";
import { configFileStamp } from "../../../shared/lib/config-files-stamp.ts";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import type {
  GenerationRequest,
  GenerationResult,
  MeasureGenerationPhase,
  PublicationGate,
} from "../models/generate.ts";
import type { CompilerOutput } from "../models/compiler-inputs.ts";
import { listCacheInputs, rebuildLocalArchive } from "./build-cache.ts";
import { prepareCompilerOutput } from "./compiler-inputs.ts";
import { stageTypesOutput } from "./generated-zip.ts";
import { rebuildConfigFingerprint } from "./inputs-fingerprint.ts";
import { prepareGeneration } from "./load-project.ts";

export async function generateTypesOnDisk(
  input: GenerationRequest,
  measure: MeasureGenerationPhase,
  recordCompilerProcessMs: (durationMs: number) => void,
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
  const parallel = local && input.parallel === true;
  let staged: ReturnType<typeof stageTypesOutput>;
  let output: CompilerOutput | undefined;
  const verifyCompilerInputs = async () => {
    if (output?.verifyResolution) await measure("inputsMs", output.verifyResolution);
    if (output?.verifyContents) await measure("inputsMs", output.verifyContents);
  };
  const generateWithChecks = async () => {
    output = await measure("inputsMs", () =>
      prepareCompilerOutput(
        mfRequire,
        remote,
        input.appDir,
        compilerCwd,
        local,
        (readAssets) =>
          (staged =
            remote &&
            stageTypesOutput(
              remote,
              zipPath,
              input.appDir,
              readAssets,
              verifyBuildConfig,
              registry,
              publication,
            )),
        measure,
        parallel,
      ),
    );
    if (staged && !output?.verifyResolution)
      throw new Error("Could not verify compiler inputs for type publication");
    if (parallel) {
      try {
        if (remote?.afterGenerate) throw new Error("afterGenerate needs exclusive access");
        if (!output?.writePaths) throw new Error("Compiler write paths unavailable");
        const { paths, declarationTrees } = await output.writePaths();
        for (const file of [zipPath, ...paths]) {
          const resolved = resolveTypesPath(input.appDir, file);
          const stat = lstatSync(resolved, { throwIfNoEntry: false });
          if (stat?.isFile() && stat.nlink > 1) throw new Error("Shared output file");
        }
        const roots = [
          ...new Set(declarationTrees.map((dir) => resolveTypesPath(input.appDir, dir))),
        ];
        for (const root of roots) {
          if (roots.some((parent) => parent !== root && pathIsInside(parent, root))) continue;
          if (lstatSync(root, { throwIfNoEntry: false }))
            assertTreeInside(root, { rejectHardLinks: true });
        }
      } catch (cause) {
        throw new DiagnosticError(
          "Type generation needs exclusive access",
          { stage: "generation", reason: "parallel-output" },
          { cause },
        );
      }
    }
    return generate(measure, recordCompilerProcessMs, output, staged);
  };
  try {
    if (!local) {
      const generated = await generateWithChecks();
      const zip = generated.publish ? await generated.publish(verifyCompilerInputs) : generated;
      return { archive: { ...zip, inputsFingerprint: null, current: false }, port };
    }
    const { inputs, reason, detail } = await measure("inputsMs", () =>
      listCacheInputs(mfRequire, remote, input.appDir, compilerCwd, measure),
    );
    const archive = await rebuildLocalArchive(
      input,
      zipPath,
      inputs,
      generateWithChecks,
      measure,
      reason,
      verifyCompilerInputs,
    );
    if (archive.cacheReason === "compiler-unverified" && detail) archive.cacheDetail = detail;
    return { archive, port };
  } finally {
    const stage = staged;
    if (stage) await measure("stagedCleanupMs", async () => stage.dispose());
  }
}
