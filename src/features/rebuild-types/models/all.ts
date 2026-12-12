import type { ConfirmationStore } from "../../../entities/federated-types/index.ts";
import type { LocalApp } from "../../../entities/microfrontend/index.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import type { SourceProblem } from "../../../shared/models/source-problem.ts";
import type { CacheInputFailure, CacheReason } from "./compiler-inputs.ts";
import type { GenerationPhaseTimings } from "./generate.ts";

export type RebuildAllContext = {
  apps: readonly LocalApp[];
  report?: RebuildAllReport;
  target?: string;
  buildConcurrency?: number;
  useBuildCache?: boolean;
  experimentalTsPatchCache?: boolean;
  experimentalTspcApi?: boolean;
  confirmations: ConfirmationStore;
  envMode: string;
  rebuildCommand: string;
  refetchCommand: string;
  zipPathOverride(app: LocalApp): string | undefined;
  rebuildConfigStamp?(app: LocalApp): Promise<string>;
  fingerprintInputs?(
    app: LocalApp,
    customZipPath: string | null,
    tsconfigFingerprint: string,
    dependencies: readonly [string, string, string][],
  ): Promise<string>;
  typesDirectoryChanged?(consumer: string, alias?: string): void;
  persist(): void | PromiseLike<void>;
  progress?(name: string, index: number, total: number): void;
  status?(updates: readonly RebuildAppStatus[]): void;
  log?: LogContext;
  signal?: AbortSignal;
  onFinishing?(): void;
};

type RebuildIssue = {
  app: string;
  reason: string;
  problems?: readonly SourceProblem[];
};

export type RebuildAppTimings = Partial<GenerationPhaseTimings> & {
  totalMs: number;
  dependencyTypesMs: number;
  verifyMs: number;
};

export type RebuildAppStatus = {
  app: string;
  settingsKey?: string;
  status:
    | "queued"
    | "running"
    | "rebuilt"
    | "cached"
    | "current"
    | "installed"
    | "skipped"
    | "cancelled"
    | "failed"
    | "not-applicable";
  reason?: string;
  problems?: readonly SourceProblem[];
  installed?: readonly string[];
  builtAt?: number;
  reusedAt?: number;
  cacheReason?: CacheReason;
  cacheDetail?: CacheInputFailure;
  timings?: RebuildAppTimings;
};

export type RebuildAllReport = {
  rebuilt: string[];
  current: string[];
  installed: { consumer: string; alias: string }[];
  skipped: RebuildIssue[];
  failed: RebuildIssue[];
};

export function createRebuildAllReport(): RebuildAllReport {
  return { rebuilt: [], current: [], installed: [], skipped: [], failed: [] };
}
