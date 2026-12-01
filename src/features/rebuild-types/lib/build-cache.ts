import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import type {
  CacheUnavailable,
  CompilerInputs,
  CompilerRemoteOptions,
} from "../models/compiler-inputs.ts";
import type {
  LocalGenerationInput,
  LocalGenerationResult,
  MeasureGenerationPhase,
  PreparedGeneratedZip,
} from "../models/generate.ts";
import { compilerInputsFingerprint } from "./compiler-inputs.ts";
import { readTypesZip } from "./generated-zip.ts";

const run = promisify(execFile);

export async function listCacheInputs(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
  configuredCwd: string | undefined,
  measure: MeasureGenerationPhase,
): Promise<CompilerInputs | null> {
  // Extraction can add declarations to the ZIP that the compiler never reads.
  if (
    !remote ||
    (remote.compilerInstance ?? "tsc") !== "tsc" ||
    remote.implementation ||
    remote.extractRemoteTypes ||
    remote.extractThirdParty
  )
    return null;
  try {
    const { retrieveRemoteConfig } = mfRequire("@module-federation/dts-plugin/core") as {
      retrieveRemoteConfig(options: CompilerRemoteOptions): {
        tsConfig: unknown;
        mapComponentsToExpose: Record<string, string>;
      };
    };
    const { tsConfig, mapComponentsToExpose } = retrieveRemoteConfig(remote);
    const sdkRequire = createRequire(mfRequire.resolve("@module-federation/dts-plugin"));
    const { TEMP_DIR } = sdkRequire("@module-federation/sdk") as { TEMP_DIR: string };
    const cwd = path.resolve(appDir, configuredCwd ?? remote.context ?? appDir);
    const compilerPackage = createRequire(path.join(cwd, "package.json")).resolve(
      "typescript/package.json",
      { paths: [cwd, appDir] },
    );
    const { bin } = JSON.parse(await readFile(compilerPackage, "utf8")) as {
      bin?: string | { tsc?: string };
    };
    const tsc = path.resolve(
      path.dirname(compilerPackage),
      typeof bin === "string" ? bin : (bin?.tsc ?? "./bin/tsc"),
    );

    // Relative compiler options resolve from the same directory as the SDK's temporary config.
    const directory = path.join(cwd, "node_modules", TEMP_DIR);
    const file = path.join(directory, `mf-dashboard-inputs-${randomUUID()}.json`);
    const config = JSON.stringify(tsConfig);
    const listFiles = async () => {
      await mkdir(directory, { recursive: true });
      await writeFile(file, config, { flag: "wx" });
      try {
        const { stdout } = await measure("inputCompilerMs", () =>
          run(process.execPath, [tsc, "--listFilesOnly", "--pretty", "false", "--project", file], {
            cwd,
            encoding: "utf8",
            timeout: 60_000,
            maxBuffer: 16 * 1024 * 1024,
          }),
        );
        return stdout;
      } finally {
        await rm(file, { force: true });
      }
    };
    const files = (await listFiles()).split(/\r?\n/).filter(Boolean);
    if (!files.length || files.some((file) => !path.isAbsolute(file))) return null;
    return {
      config: JSON.stringify([config, mapComponentsToExpose, remote.generateAPITypes]),
      files: [compilerPackage, tsc, ...files],
    };
  } catch {
    return null;
  }
}

export async function rebuildLocalArchive(
  input: LocalGenerationInput,
  zipPath: string,
  inputs: CompilerInputs | null,
  generate: () => Promise<PreparedGeneratedZip>,
  measure: MeasureGenerationPhase = (_phase, work) => work(),
  unavailable?: CacheUnavailable,
  verifyCompilerInputs?: () => Promise<void>,
): Promise<LocalGenerationResult> {
  const fingerprintInputs = (value: CompilerInputs) =>
    measure("inputsMs", () =>
      measure("inputHashMs", () => compilerInputsFingerprint(input.workspaceFingerprint, value)),
    );
  const fingerprint = inputs ? await fingerprintInputs(inputs) : null;
  const { confirmed, cacheBypass } = input;
  let cacheReason: NonNullable<LocalGenerationResult["cacheReason"]>;
  if (cacheBypass === "cache-disabled" || cacheBypass === "forced-rebuild")
    cacheReason = cacheBypass;
  else if (!inputs) cacheReason = unavailable ?? "compiler-unverified";
  else if (cacheBypass === "source-changed") cacheReason = cacheBypass;
  else if (!confirmed) cacheReason = "no-confirmation";
  else if (confirmed.zipPath !== zipPath) cacheReason = "zip-path-changed";
  else if (confirmed.inputsFingerprint !== fingerprint) cacheReason = "inputs-changed";
  else {
    const zip = await measure("zipMs", () => readTypesZip(zipPath));
    if (zip && zip.zipHash === confirmed.zipHash)
      return { ...zip, inputsFingerprint: fingerprint, current: true, cacheReason: "cache-hit" };
    cacheReason = zip ? "zip-changed" : "zip-missing-or-invalid";
  }
  const generated = await generate();
  const { publish } = generated;
  const verifyFingerprint = async () => {
    if (inputs && (await fingerprintInputs(inputs)) !== fingerprint)
      throw new Error("Compiler inputs changed during type generation");
  };
  const zip = publish
    ? await publish(async () => {
        await verifyCompilerInputs?.();
        await verifyFingerprint();
      })
    : generated;
  if (!publish) await verifyFingerprint();
  return { ...zip, inputsFingerprint: fingerprint, current: false, cacheReason };
}
