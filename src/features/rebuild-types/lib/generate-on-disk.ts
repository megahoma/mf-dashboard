import { lstatSync } from "node:fs";
import path from "node:path";
import { resolveTypesPath } from "../../../entities/federated-types/index.ts";
import { assertTreeInside } from "../../../entities/federated-types/lib/types-tree.ts";
import { configFileStamp } from "../../../shared/lib/config-files-stamp.ts";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type {
  GenerationRequest,
  GenerationResult,
  MeasureGenerationPhase,
  PublicationGate,
} from "../models/generate.ts";
import { declaredCompilerInputs, rebuildLocalArchive } from "./build-cache.ts";
import { listCompilerInputs } from "./compiler-inputs.ts";
import { stageTypesOutput } from "./generated-zip.ts";
import { rebuildConfigFingerprint } from "./inputs-fingerprint.ts";
import { prepareGeneration } from "./load-project.ts";

export async function generateTypesOnDisk(
  input: GenerationRequest,
  measure: MeasureGenerationPhase,
  registry?: string,
  publication?: PublicationGate,
  captureDirectory?: string,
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
    () => prepareGeneration(input, captureDirectory, registry),
  );
  const local = "workspaceFingerprint" in input;
  let staged: ReturnType<typeof stageTypesOutput>;
  try {
    const automatic = await measure("inputsMs", () =>
      listCompilerInputs(
        mfRequire,
        remote,
        input.appDir,
        compilerCwd,
        local && input.declaredCacheInputs !== undefined,
        !local,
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
        local && registry
          ? {
              registry,
              workspaceFingerprint: input.workspaceFingerprint,
              previous: input.compilerDiscovery,
            }
          : undefined,
      ),
    );
    const { verifyResolution, verifyContents } = automatic.inputs ?? automatic.output ?? {};
    if (staged && !verifyResolution)
      throw new Error("Could not verify compiler inputs for type publication");
    const verifyCompilerInputs = async () => {
      if (verifyResolution) await measure("inputsMs", verifyResolution);
      if (verifyContents) await measure("inputsMs", verifyContents);
    };
    if (!local) {
      const generated = await generate(measure, automatic.output, staged);
      const { publish } = generated;
      const zip = publish ? await publish(verifyCompilerInputs) : generated;
      return {
        archive: {
          ...zip,
          inputsFingerprint: null,
          current: false,
        },
        port,
      };
    }
    const { inputs, reason } = declaredCompilerInputs(
      input.appDir,
      [
        remote?.compilerInstance ?? "tsc",
        path.resolve(input.appDir, compilerCwd ?? remote?.context ?? input.appDir),
        process.execPath,
        process.version,
      ],
      input.declaredCacheInputs,
      automatic,
    );
    let apiPath: string | null | undefined;
    if (inputs && remote?.generateAPITypes) {
      apiPath = null;
      try {
        const { retrieveTypesAssetsInfo } = mfRequire("@module-federation/dts-plugin/core") as {
          retrieveTypesAssetsInfo(options: typeof remote): {
            zipTypesPath: string;
            apiTypesPath: string;
          };
        };
        const assets = retrieveTypesAssetsInfo(remote);
        if (
          assets.zipTypesPath === zipPath &&
          assets.apiTypesPath === zipPath.replace(/\.zip$/, ".d.ts")
        )
          apiPath = assets.apiTypesPath;
      } catch {
        // Without SDK-verified output paths, the API declaration cannot be used as cache evidence.
      }
    }
    const archive = await rebuildLocalArchive(
      input,
      zipPath,
      inputs ?? (staged ? automatic.inputs : undefined) ?? null,
      async () => {
        if (input.parallel) {
          try {
            if (remote?.afterGenerate) throw new Error("afterGenerate needs exclusive access");
            if (!inputs?.writePaths) throw new Error("Compiler write paths unavailable");
            const { paths, declarationTrees } = await inputs.writePaths();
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
        return generate(measure, inputs ?? automatic.inputs ?? automatic.output, staged);
      },
      measure,
      reason,
      verifyCompilerInputs,
      apiPath,
    );
    return {
      archive:
        inputs?.discovery && inputs.discovery === input.compilerDiscovery
          ? { ...archive, compilerResolutionReused: true }
          : archive,
      port,
      compilerDiscovery: archive.inputsFingerprint ? inputs?.discovery : undefined,
    };
  } finally {
    staged?.dispose();
  }
}
