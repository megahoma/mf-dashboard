import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "../../../shared/lib/record.ts";
import type {
  CacheInputFailure,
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

type CacheInputLookup =
  | { inputs: CompilerInputs; reason?: never; detail?: never }
  | { inputs: null; reason: CacheUnavailable; detail?: CacheInputFailure };

export async function listCacheInputs(
  mfRequire: NodeJS.Require,
  remote: CompilerRemoteOptions | undefined,
  appDir: string,
  configuredCwd: string | undefined,
  measure: MeasureGenerationPhase,
): Promise<CacheInputLookup> {
  if (!remote)
    return { inputs: null, reason: "compiler-unverified", detail: "remote-options-missing" };
  if (remote.afterGenerate) return { inputs: null, reason: "after-generate-hook" };
  // Extraction can add declarations to the ZIP that the compiler never reads.
  if (remote.extractRemoteTypes || remote.extractThirdParty)
    return { inputs: null, reason: "extraction-unverified" };
  if ((remote.compilerInstance ?? "tsc") !== "tsc")
    return { inputs: null, reason: "compiler-unverified", detail: "unsupported-compiler" };
  if (remote.implementation)
    return { inputs: null, reason: "compiler-unverified", detail: "custom-implementation" };
  let detail: CacheInputFailure = "sdk-unavailable";
  try {
    const { retrieveRemoteConfig } = mfRequire("@module-federation/dts-plugin/core") as {
      retrieveRemoteConfig(options: CompilerRemoteOptions): {
        tsConfig: unknown;
        mapComponentsToExpose: Record<string, string>;
      };
    };
    const { tsConfig, mapComponentsToExpose } = await measure(
      "inputSdkConfigMs",
      async () => retrieveRemoteConfig(remote),
      "cache-sdk-config",
    );
    const sdkRequire = createRequire(mfRequire.resolve("@module-federation/dts-plugin"));
    const { TEMP_DIR } = sdkRequire("@module-federation/sdk") as { TEMP_DIR: string };
    detail = "compiler-unavailable";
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
    detail = "temporary-config-failed";
    await mkdir(directory, { recursive: true });
    await writeFile(file, config, { flag: "wx" });
    let files: string[];
    try {
      detail = "compiler-failed";
      const { stdout } = await measure(
        "inputCompilerMs",
        () =>
          run(
            process.execPath,
            [
              tsc,
              "--listFilesOnly",
              "--generateTrace",
              "null",
              "--pretty",
              "false",
              "--project",
              file,
            ],
            { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
          ),
        "--listFilesOnly",
      );
      files = stdout.split(/\r?\n/).filter(Boolean);
      detail = "temporary-config-failed";
    } finally {
      await rm(file, { force: true });
    }
    if (!files.length || files.some((file) => !path.isAbsolute(file)))
      return { inputs: null, reason: "compiler-unverified", detail: "invalid-file-list" };
    return {
      inputs: {
        config: JSON.stringify([config, mapComponentsToExpose, remote.generateAPITypes]),
        files: [compilerPackage, tsc, ...files],
      },
    };
  } catch (error) {
    if (detail === "compiler-failed" && isRecord(error)) {
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") detail = "compiler-output-limit";
      else if (error.killed === true && error.signal === "SIGTERM") detail = "compiler-timeout";
    }
    return { inputs: null, reason: "compiler-unverified", detail };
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
    measure(
      "inputsMs",
      () =>
        measure(
          "inputHashMs",
          () => compilerInputsFingerprint(input.workspaceFingerprint, value),
          "hash-files",
        ),
      "fingerprint",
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
