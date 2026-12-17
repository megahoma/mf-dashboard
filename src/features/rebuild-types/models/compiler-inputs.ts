export const TSPC_API_ENV = "MF_DASHBOARD_EXPERIMENTAL_TSPC_API";

export const TSPC_API_PROBE_EXIT = {
  "cli-fallback-probe-typescript-version": 40,
  "cli-fallback-probe-config-invalid": 41,
  "cli-fallback-probe-config-changed": 42,
  "cli-fallback-probe-unsupported-options": 43,
  "cli-fallback-probe-compiler-diagnostics": 44,
  "cli-fallback-unverified-file-list": 45,
} as const;
const probeChecks = Object.keys(TSPC_API_PROBE_EXIT) as (keyof typeof TSPC_API_PROBE_EXIT)[];

const sdkBuildInfoBypasses = [
  "sdk-context-unverified",
  "custom-build-info",
  "compiler-response-file",
  "compiler-config-unverified",
] as const;
export type SdkBuildInfoBypass = (typeof sdkBuildInfoBypasses)[number];

export const TSPC_API_DECISIONS = [
  "selected",
  "cli-fallback-probe-failed",
  ...probeChecks,
  "cli-fallback-warm-up-failed",
  "cli-fallback-unexpected-version",
  "environment-unset",
  "environment-disabled",
  "isolated-mode-required",
  "exclusive-retained",
  ...sdkBuildInfoBypasses,
  "compiler-context-rejected",
  "preflight-rejected",
  "unsupported-ts-patch-version",
  "unsupported-typescript-version",
  "staged-output",
  "types-not-retained",
  "emit-config-unverified",
  "transformer-resolution-failed",
  "transformer-unverified",
  "transformer-manifest-failed",
  "transformer-nested-manifest",
  "unsupported-transformer-version",
  "transformer-tsp-metadata",
] as const;

export type TspcApiDecision = (typeof TSPC_API_DECISIONS)[number];

export type TspcApiProcessFailure =
  { kind: "timeout" | "output-limit" } | { kind: "exit-code"; exitCode: number };

export function tspcApiProbeFailure(code: unknown): TspcApiDecision {
  return (
    probeChecks.find((check) => TSPC_API_PROBE_EXIT[check] === code) ?? "cli-fallback-probe-failed"
  );
}

export type CompilerRemoteOptions = {
  context?: string;
  outputDir?: string;
  moduleFederationConfig?: unknown;
  typesFolder?: string;
  compiledTypesFolder?: string;
  tsConfigPath?: string;
  deleteTypesFolder?: boolean;
  deleteTsConfig?: boolean;
  abortOnError?: boolean;
  compileInChildProcess?: boolean;
  compilerInstance?: string;
  implementation?: string;
  generateAPITypes?: boolean;
  afterGenerate?: (info: unknown) => void;
  extractRemoteTypes?: boolean;
  extractThirdParty?: boolean | object;
};

export type CompilerOutput = {
  freshBuildInfo?: boolean;
  emitConfig?: { path: string; original: string; compilerDirectory: string };
  tspcZipCheck?: {
    inputs(workspaceFingerprint: string): Promise<string>;
    outputs(): Promise<string>;
    verifyDeclarations(): Promise<void>;
  };
  verifyResolution?: () => Promise<void>;
  verifyContents?: () => Promise<void>;
  writePaths?: () => Promise<{ paths: readonly string[]; declarationTrees: readonly string[] }>;
};

export type CompilerInputs = {
  config: string;
  files: readonly string[];
};

export type CacheUnavailable =
  | SdkBuildInfoBypass
  | "compiler-unverified"
  | "transformer-unverified"
  | "extraction-unverified"
  | "retained-compiler-config"
  | "after-generate-hook"
  | "custom-command";

export type CacheInputFailure =
  | "tspc-zip-inputs"
  | "tspc-zip-check-emit"
  | "remote-options-missing"
  | "unsupported-compiler"
  | "custom-implementation"
  | "sdk-unavailable"
  | "compiler-unavailable"
  | "temporary-config-failed"
  | "compiler-timeout"
  | "compiler-output-limit"
  | "compiler-failed"
  | "invalid-file-list";

export type CacheBypass = "cache-disabled" | "forced-rebuild" | "source-changed";

export type CacheReason =
  | CacheUnavailable
  | CacheBypass
  | "no-confirmation"
  | "inputs-changed"
  | "inputs-unavailable"
  | "zip-path-changed"
  | "zip-missing-or-invalid"
  | "zip-changed"
  | "api-types-missing-or-invalid"
  | "api-types-changed"
  | "retained-types-changed"
  | "cache-hit";
