import type { CompilerRead } from "../compiler-discovery.mts";

export type CompilerDiscovery = {
  key: string;
  shownConfig: string;
  resolution: { files: string[]; packageManifests: string[] };
  reads: CompilerRead[];
};

export type CompilerRemoteOptions = {
  context?: string;
  typesFolder?: string;
  tsConfigPath?: string;
  deleteTypesFolder?: boolean;
  deleteTsConfig?: boolean;
  abortOnError?: boolean;
  compilerInstance?: string;
  implementation?: string;
  generateAPITypes?: boolean;
  afterGenerate?: (info: unknown) => void;
  extractRemoteTypes?: boolean;
  extractThirdParty?: boolean | object;
};

export type CompilerOutput = {
  freshBuildInfo?: boolean;
  verifyResolution?: () => Promise<void>;
  verifyContents?: () => Promise<void>;
};

export type CompilerInputs = CompilerOutput & {
  config: string;
  files: readonly string[];
  packageManifests?: readonly string[];
  declaredFiles?: readonly string[];
  retainedTypesPath?: string;
  discovery?: CompilerDiscovery;
  env?: readonly string[];
  writePaths?: () => Promise<{ paths: readonly string[]; declarationTrees: readonly string[] }>;
};

export type CacheUnavailable =
  | "compiler-unverified"
  | "transformer-unverified"
  | "extraction-unverified"
  | "retained-compiler-config"
  | "after-generate-hook"
  | "custom-inputs-required"
  | "declared-inputs-unavailable";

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

export type CompilerInputDiscovery =
  | { inputs: CompilerInputs; reason?: never; output?: never }
  | { inputs?: never; reason: CacheUnavailable; allowDeclaredOnly?: true; output?: CompilerOutput };
