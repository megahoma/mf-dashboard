import type { EncodedArchiveIndex } from "../../../entities/federated-types/models/install.ts";
import type { ConfigDirectory, LocalApp } from "../../../entities/microfrontend/index.ts";
import type { DiagnosticDetails } from "../../../shared/models/diagnostic-error-types.ts";
import type { LogFields } from "../../../shared/models/logging.ts";
import type { SourceProblem } from "../../../shared/models/source-problem.ts";
import { cliDefaults } from "../config/generate.ts";
import type { observeDtsPhases } from "../lib/dts-phase-timings.ts";
import type { DtsReadProfile } from "../lib/dts-read-overlap.ts";
import type {
  CacheBypass,
  CacheInputFailure,
  CacheReason,
  CompilerRemoteOptions,
  TspcApiDecision,
  TspcApiProcessFailure,
} from "./compiler-inputs.ts";
import type { ZipEmitFailure } from "./tspc-zip-emit.ts";

export const GENERATION_REGISTRY_ENV = "MF_DASHBOARD_GENERATION_REGISTRY";

type GeneratedDts = {
  typesFolder?: string;
  outputDir?: string;
  tsConfigPath?: string;
  compilerInstance?: string;
  abortOnError?: boolean;
  compileInChildProcess?: boolean;
  extractRemoteTypes?: boolean;
  afterGenerate?: (info: unknown) => void;
};

type DtsOptions = {
  cwd?: string;
  tsConfigPath?: string;
  generateTypes?: boolean | GeneratedDts;
  consumeTypes?: boolean | { typesFolder?: string };
};

export type MfOptions = {
  name?: string;
  exposes?: Record<string, string>;
  remotes?: Record<string, string>;
  dts?: boolean | DtsOptions;
};

type RsbuildConfig = {
  plugins?: unknown[];
  server?: { port?: number };
  devServer?: { port?: number };
  output?: { distPath?: { root?: string } };
};

export type RsbuildConfigExport =
  | RsbuildConfig
  | ((params: {
      command: "build";
      env: string;
      envMode: string;
    }) => RsbuildConfig | Promise<RsbuildConfig>);

export type DtsManagerOptions = { remote?: CompilerRemoteOptions };

export type DtsApi = {
  isTSProject: (dts: unknown, context: string) => boolean;
  normalizeDtsOptions: (
    options: MfOptions,
    context: string,
    defaults: typeof cliDefaults,
  ) => DtsOptions | false;
  normalizeGenerateTypesOptions: (input: {
    context: string;
    outputDir: string;
    dtsOptions: DtsOptions;
    pluginOptions: MfOptions;
  }) => DtsManagerOptions | undefined;
  generateTypesAPI: (input: { dtsManagerOptions: DtsManagerOptions }) => Promise<void>;
};

export type LocalGeneratedZip = {
  zipPath: string;
  zipHash: string;
  archiveIndex?: EncodedArchiveIndex;
};

export type PreparedGeneratedZip = LocalGeneratedZip & {
  publish?(verifyInputs: () => Promise<void>): Promise<LocalGeneratedZip>;
};

export type GeneratedZip = LocalGeneratedZip & {
  zipUrl: string;
};

export type GenerationInput = {
  appDir: string;
  name: string;
  configFile: string;
  configInputs?: LocalApp["configInputs"];
  configDependencies?: LocalApp["configDependencies"];
  bundler?: "rslib";
  envMode: string;
  env?: Readonly<Record<string, string>>;
  allowLocalEnv?: boolean;
  configDirectory?: ConfigDirectory;
  buildArchiveIndex?: true;
  profileReadOverlap?: true;
  experimentalTspcApi?: boolean;
};

export type LocalGenerationInput = GenerationInput & {
  parallel?: boolean;
  exclusiveSlot?: true;
  tsPatchCacheRoot?: string;
  workspaceFingerprint: string;
  confirmed?: LocalGeneratedZip & { inputsFingerprint: string };
  cacheBypass?: CacheBypass;
};

export const DTS_PROGRAM_IO_OPERATIONS = [
  "fileExists",
  "readFile",
  "directoryExists",
  "readDirectory",
  "getDirectories",
  "realpath",
] as const;
const dtsProgramIoMetrics = ["UniquePaths", "RepeatedCalls", "UniqueMs", "RepeatedMs"] as const;
type DtsProgramIoOperation = (typeof DTS_PROGRAM_IO_OPERATIONS)[number];
type DtsProgramIoMetric = (typeof dtsProgramIoMetrics)[number];

export function dtsProgramIoField(
  operation: DtsProgramIoOperation,
  metric: DtsProgramIoMetric,
): `dtsCreateProgram${Capitalize<DtsProgramIoOperation>}${DtsProgramIoMetric}` {
  const name =
    `${operation[0].toUpperCase()}${operation.slice(1)}` as Capitalize<DtsProgramIoOperation>;
  return `dtsCreateProgram${name}${metric}`;
}

export const DTS_DEPENDENCY_SCAN_DIAGNOSTICS = [
  "dtsCreateProgramMs",
  "dtsCreateProgramCalls",
  "dtsListFilesOnlyMs",
  "dtsListFilesOnlyCalls",
  ...DTS_PROGRAM_IO_OPERATIONS.flatMap((operation) =>
    dtsProgramIoMetrics.map((metric) => dtsProgramIoField(operation, metric)),
  ),
] as const;

export const DTS_PHASE_TIMINGS = [
  "dtsBeforeCompilerMs",
  "dtsTsConfigBeforeCompilerMs",
  "dtsDependencyScanBeforeCompilerMs",
  ...DTS_DEPENDENCY_SCAN_DIAGNOSTICS,
  "dtsRealpathBeforeCompilerMs",
  "dtsRemoteTypesCopyMs",
  "dtsDeclarationsMs",
  "dtsCreateZipMs",
  "dtsAfterZipMs",
  "dtsZipToWorkerReplyMs",
  "dtsTsConfigAfterZipMs",
  "dtsDependencyScanAfterZipMs",
  "dtsRealpathAfterZipMs",
  "dtsApiTypesWriteMs",
  "dtsCleanupMs",
  "dtsAfterGenerateMs",
] as const;
export type DtsPhaseTimings = Partial<Record<(typeof DTS_PHASE_TIMINGS)[number], number>>;

export type CompilerMeasurements = {
  recordProcessMs(durationMs: number): void;
  recordTsPatchCache?(profile: LogFields): void;
  recordTspcApi?(decision: TspcApiDecision, failure?: TspcApiProcessFailure): void;
  dtsProfile?: ReturnType<typeof observeDtsPhases>;
};

export type GenerationPhaseTimings = DtsPhaseTimings & {
  prepareMs: number;
  inputsMs: number;
  inputCompilerMs?: number;
  inputHashMs?: number;
  inputRuntimeMs?: number;
  inputSdkConfigMs?: number;
  compileMs: number;
  compilerProcessMs?: number;
  zipMs: number;
  zipPrepareMs?: number;
  zipPublishMs?: number;
  stagedCleanupMs?: number;
};

export function emptyGenerationPhaseTimings(): GenerationPhaseTimings {
  return { prepareMs: 0, inputsMs: 0, compileMs: 0, zipMs: 0 };
}

export type MeasureGenerationPhase = <T>(
  phase: keyof GenerationPhaseTimings,
  work: () => Promise<T>,
  operation?: string,
) => Promise<T>;

export type GenerationProcessTimings = GenerationPhaseTimings & {
  workerStartupMs?: number;
  workerExitMs?: number;
  outputCleanupMs?: number;
};

export type GenerationTimings = GenerationProcessTimings & {
  queueMs: number;
  processMs: number;
};

export type LocalGenerationResult = LocalGeneratedZip & {
  inputsFingerprint: string | null;
  current: boolean;
  cacheReason?: CacheReason;
  cacheDetail?: CacheInputFailure;
  timings?: GenerationTimings;
  dtsReadProfile?: DtsReadProfile;
};

export type GenerationRequest = (GenerationInput | LocalGenerationInput) & {
  profileGeneration?: true;
};

export type GenerationResult = {
  archive: LocalGenerationResult;
  port: number | null;
};

export type GenerationProgress = {
  timings: GenerationPhaseTimings;
  activePhase?: keyof GenerationPhaseTimings;
};

export type GenerationReply = (
  | { result: GenerationResult; dtsReadProfile?: DtsReadProfile }
  | {
      error: string;
      details?: DiagnosticDetails;
      problems?: readonly SourceProblem[];
    }
) & { kind: "mf-dashboard.generation-reply"; timings: GenerationPhaseTimings };

export type GenerationMessage =
  | GenerationReply
  | ({ kind: "mf-dashboard.generation-progress" } & GenerationProgress)
  | {
      kind: "mf-dashboard.input-timing";
      failure?: ZipEmitFailure;
      phase: string;
      operation: string;
      startMs: number;
      endMs: number;
      succeeded: boolean;
    }
  | { kind: "mf-dashboard.zip-verification"; profile: LogFields }
  | { kind: "mf-dashboard.ts-patch-cache"; profile: LogFields }
  | {
      kind: "mf-dashboard.tspc-api";
      decision: TspcApiDecision;
      failure?: TspcApiProcessFailure;
      settingEnabled: boolean;
      workerEnvPresent: boolean;
      workerEnabled: boolean;
    }
  | { kind: "mf-dashboard.compiler-timing"; compilerProcessMs: number }
  | { kind: "mf-dashboard.before-publish"; requestId: number }
  | { kind: "mf-dashboard.publication-finished"; error?: string; keepRecovery?: boolean };

export type PublicationDecision = {
  kind: "mf-dashboard.publish-decision";
  requestId: number;
  error?: string;
};

export type PublicationGate = {
  request(): Promise<void>;
  claim(): boolean;
  finish(error?: string, keepRecovery?: boolean): Promise<void>;
};
