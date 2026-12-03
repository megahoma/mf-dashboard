export type CompilerRemoteOptions = {
  context?: string;
  typesFolder?: string;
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
  verifyResolution?: () => Promise<void>;
  verifyContents?: () => Promise<void>;
  writePaths?: () => Promise<{ paths: readonly string[]; declarationTrees: readonly string[] }>;
};

export type CompilerInputs = {
  config: string;
  files: readonly string[];
};

export type CacheUnavailable =
  | "compiler-unverified"
  | "transformer-unverified"
  | "extraction-unverified"
  | "retained-compiler-config"
  | "after-generate-hook"
  | "custom-command";

export type CacheInputFailure =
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
