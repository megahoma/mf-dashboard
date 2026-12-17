import type { DiagnosticDetails } from "../../../shared/models/diagnostic-error-types.ts";
import type { SourceProblem } from "../../../shared/models/source-problem.ts";
import type { LogContext, LogFields, LogLevel } from "../../../shared/models/logging.ts";
import type { OwnedTypesDirectory } from "../lib/destination.ts";
import type { ComparisonArchive, SdkDeclarationCheck } from "./install.ts";

export type EvidenceTask =
  | {
      kind: "sources";
      folder: string;
      tsconfig: string | null;
      typesFolder: string;
      fresh?: boolean;
    }
  | {
      kind: "sources-for-file";
      folder: string;
      tsconfig: string | null;
      typesFolder: string;
      file: string;
    }
  | { kind: "contains"; folder: string; tsconfig: string | null; typesFolder: string; file: string }
  | {
      kind: "installed";
      destination: string | null;
      fresh?: boolean;
      archive?: ComparisonArchive;
      local?: { confirmedFingerprint?: string };
      measureReads?: true;
    }
  | { kind: "installed-retry"; destination: string }
  | {
      kind: "archive";
      bytes: Uint8Array;
      appDir: string;
      staging?: OwnedTypesDirectory;
      bounded?: true;
      buildIndex?: true;
      profileVerification?: true;
      sdkCheck?: SdkDeclarationCheck;
    }
  | { kind: "archive-comparison"; bytes: Uint8Array };

export type EvidenceRequest = EvidenceTask & { debug?: boolean };

export type EvidenceReply = {
  value?: unknown;
  events: { level: LogLevel; event: string; fields?: LogFields }[];
  error?: {
    message: string;
    code?: string;
    details?: DiagnosticDetails;
    problems?: readonly SourceProblem[];
  };
};

export type Pending = {
  task: EvidenceTask;
  log: LogContext;
  queuedAt: number;
  startedAt: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
};
