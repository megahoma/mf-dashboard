import path from "node:path";
import type {
  CacheUnavailable,
  CompilerInputDiscovery,
  CompilerInputs,
} from "../models/compiler-inputs.ts";
import type {
  LocalGenerationInput,
  LocalGenerationResult,
  MeasureGenerationPhase,
  PreparedGeneratedZip,
} from "../models/generate.ts";
import { compilerInputsFingerprint } from "./compiler-inputs.ts";
import { apiTypesRevision, readApiTypesHash, readTypesZip } from "./generated-zip.ts";

export function declaredCompilerInputs(
  cwd: string,
  identity: readonly unknown[],
  declaration: unknown,
  automatic: CompilerInputDiscovery,
): CompilerInputDiscovery {
  if (declaration === undefined || (automatic.reason && !automatic.allowDeclaredOnly))
    return automatic;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration))
    return { reason: "declared-inputs-unavailable" };
  const { files, env = [] } = declaration as Record<string, unknown>;
  if (
    !Array.isArray(files) ||
    !files.length ||
    !files.every((file) => typeof file === "string" && file.trim() && !file.includes("\0")) ||
    !Array.isArray(env) ||
    !env.every((name) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
  )
    return { reason: "declared-inputs-unavailable" };
  return {
    inputs: {
      files: [],
      ...automatic.inputs,
      config: JSON.stringify(["declared-v2", cwd, identity, automatic.inputs?.config]),
      declaredFiles: [...new Set(files.map((file) => path.resolve(cwd, file)))].sort(),
      env: [...new Set(["PATH", "ComSpec", "NODE_OPTIONS", "NODE_PATH", ...env])].sort(),
    },
  };
}

export async function rebuildLocalArchive(
  input: LocalGenerationInput,
  zipPath: string,
  inputs: CompilerInputs | null,
  generate: () => Promise<PreparedGeneratedZip>,
  measure: MeasureGenerationPhase = (_phase, work) => work(),
  unavailable: CacheUnavailable = "compiler-unverified",
  beforePublish?: () => Promise<void>,
  apiPath?: string | null,
): Promise<LocalGenerationResult> {
  const fingerprintInputs = (value: CompilerInputs) =>
    measure("inputsMs", () => compilerInputsFingerprint(input.workspaceFingerprint, value));
  const fingerprint = inputs ? await fingerprintInputs(inputs).catch(() => null) : null;
  const { confirmed, cacheBypass } = input;
  let cacheReason: NonNullable<LocalGenerationResult["cacheReason"]>;
  if (cacheBypass === "cache-disabled" || cacheBypass === "forced-rebuild")
    cacheReason = cacheBypass;
  else if (!inputs) cacheReason = unavailable;
  else if (!fingerprint)
    cacheReason = inputs.declaredFiles ? "declared-inputs-unavailable" : "inputs-unavailable";
  else if (cacheBypass === "source-changed") cacheReason = cacheBypass;
  else if (!confirmed) cacheReason = "no-confirmation";
  else if (confirmed.zipPath !== zipPath) cacheReason = "zip-path-changed";
  else if (confirmed.inputsFingerprint !== fingerprint) cacheReason = "inputs-changed";
  else {
    const zip = await measure("zipMs", () => readTypesZip(zipPath)).catch(() => null);
    if (zip?.zipHash === confirmed.zipHash) {
      const apiHash = apiPath ? await measure("zipMs", () => readApiTypesHash(apiPath)) : undefined;
      if (apiPath === undefined || (apiHash && apiHash === confirmed.apiHash))
        return {
          ...zip,
          ...(apiHash && { apiHash }),
          inputsFingerprint: fingerprint,
          current: true,
          cacheReason: "cache-hit",
        };
      cacheReason = apiHash ? "api-types-changed" : "api-types-missing-or-invalid";
    } else {
      cacheReason = zip ? "zip-changed" : "zip-missing-or-invalid";
    }
  }
  const beforeApi = apiPath && fingerprint ? apiTypesRevision(apiPath) : undefined;
  const generated = await generate();
  const { publish } = generated;
  let apiHash: string | undefined;
  if (apiPath && fingerprint) {
    if (publish) apiHash = generated.apiHash;
    else if (beforeApi !== undefined)
      apiHash = await measure("zipMs", () => readApiTypesHash(apiPath, beforeApi));
  }
  if (publish) await beforePublish?.();
  if (inputs && fingerprint && (await fingerprintInputs(inputs)) !== fingerprint)
    throw new Error("Compiler inputs changed during type generation");
  const zip = publish ? await measure("zipMs", async () => publish()) : generated;
  return {
    ...zip,
    ...(apiHash && { apiHash }),
    inputsFingerprint: fingerprint,
    current: false,
    cacheReason,
  };
}
