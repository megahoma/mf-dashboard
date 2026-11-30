import path from "node:path";
import { EMPTY_TYPES_FINGERPRINT } from "../../../entities/federated-types/config/freshness.ts";
import { readInstalledEvidenceAsync } from "../../../entities/federated-types/lib/evidence-worker-client.mts";
import { compilerReadsUnchanged } from "../compiler-discovery.mts";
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
  unavailable?: CacheUnavailable,
  verifyCompilerInputs?: () => Promise<void>,
  apiPath?: string | null,
): Promise<LocalGenerationResult> {
  const fingerprintInputs = (value: CompilerInputs) =>
    measure("inputsMs", () => compilerInputsFingerprint(input.workspaceFingerprint, value));
  const observed = inputs ? await fingerprintInputs(inputs).catch(() => null) : null;
  const fingerprint = unavailable ? null : observed;
  const discoveryIsCurrent = () =>
    !fingerprint || !inputs?.discovery || compilerReadsUnchanged(inputs.discovery.reads);
  const verifyDiscovery = () => {
    if (!discoveryIsCurrent())
      throw new Error("Compiler resolution changed during type generation");
  };
  const retainedTypesPath = inputs?.retainedTypesPath;
  const readRetainedTypes = async () => {
    if (!retainedTypesPath) return;
    const evidence = await measure("zipMs", () =>
      readInstalledEvidenceAsync(retainedTypesPath, undefined, true),
    ).catch(() => undefined);
    const hash = evidence?.filesFingerprint;
    return hash && hash !== EMPTY_TYPES_FINGERPRINT ? hash : undefined;
  };
  const { confirmed, cacheBypass } = input;
  let cacheReason: NonNullable<LocalGenerationResult["cacheReason"]>;
  if (cacheBypass === "cache-disabled" || cacheBypass === "forced-rebuild")
    cacheReason = cacheBypass;
  else if (unavailable || !inputs) cacheReason = unavailable ?? "compiler-unverified";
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
      if (apiPath === undefined || (apiHash && apiHash === confirmed.apiHash)) {
        const retainedTypesFingerprint = await readRetainedTypes();
        if (
          !retainedTypesPath ||
          (retainedTypesFingerprint &&
            retainedTypesFingerprint === confirmed.retainedTypesFingerprint)
        ) {
          verifyDiscovery();
          return {
            ...zip,
            ...(apiHash && { apiHash }),
            ...(retainedTypesFingerprint && { retainedTypesFingerprint }),
            inputsFingerprint: fingerprint,
            current: true,
            cacheReason: "cache-hit",
          };
        }
        cacheReason = "retained-types-changed";
      } else cacheReason = apiHash ? "api-types-changed" : "api-types-missing-or-invalid";
    } else {
      cacheReason = zip ? "zip-changed" : "zip-missing-or-invalid";
    }
  }
  const beforeApi = apiPath && fingerprint ? apiTypesRevision(apiPath) : undefined;
  verifyDiscovery();
  const generated = await generate();
  const { publish } = generated;
  let apiHash: string | undefined;
  if (apiPath && fingerprint) {
    if (publish) apiHash = generated.apiHash;
    else if (beforeApi !== undefined)
      apiHash = await measure("zipMs", () => readApiTypesHash(apiPath, beforeApi));
  }
  const verifyFingerprint = async () => {
    if (inputs && observed && (await fingerprintInputs(inputs)) !== observed)
      throw new Error("Compiler inputs changed during type generation");
  };
  const zip = publish
    ? await publish(async () => {
        if (inputs && !observed)
          throw new Error("Could not verify compiler inputs for type publication");
        await verifyCompilerInputs?.();
        await verifyFingerprint();
      })
    : generated;
  if (!publish) await verifyFingerprint();
  const retainedTypesFingerprint = fingerprint ? await readRetainedTypes() : undefined;
  // Emission can create output directories that were absent during resolution.
  const verifiedFingerprint = discoveryIsCurrent() ? fingerprint : null;
  return {
    ...zip,
    ...(apiHash && { apiHash }),
    ...(retainedTypesFingerprint && { retainedTypesFingerprint }),
    inputsFingerprint: verifiedFingerprint,
    current: false,
    cacheReason,
  };
}
