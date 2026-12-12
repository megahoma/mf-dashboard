import { isRecord } from "../../../shared/lib/record.ts";

// Only attribute a reserved exit to a check if the probe reports the matching reason.
export const TSPC_ZIP_EMIT_EXIT = {
  "read-proof": 50,
  "load-compiler": 51,
  "typescript-version": 52,
  "unexpected-write": 53,
  "invalid-config": 54,
  "options-mismatch": 55,
  "create-program": 56,
  "graph-mismatch": 57,
  "pre-emit-diagnostic": 58,
  "emit-failed": 59,
  "unexpected-output": 60,
  "output-outside-tree": 61,
  "declaration-stat": 62,
  "declaration-not-file": 63,
  "declaration-hardlink": 64,
  "declaration-realpath": 65,
  "declaration-path-mismatch": 66,
  "declaration-read": 67,
  "declaration-content-mismatch": 68,
  "emit-diagnostic": 69,
  "emit-skipped": 70,
  "empty-emit": 71,
  "incomplete-emit": 72,
} as const;

const reasons = Object.keys(TSPC_ZIP_EMIT_EXIT) as (keyof typeof TSPC_ZIP_EMIT_EXIT)[];
export function zipEmitReason(code: number) {
  return reasons.find((reason) => TSPC_ZIP_EMIT_EXIT[reason] === code);
}

const otherFailures = [
  "setup",
  "invalid-reply",
  "output-limit",
  "timeout",
  "exit-code",
  "signal",
] as const;
const signals = ["SIGKILL", "SIGTERM", "SIGABRT", "SIGSEGV", "SIGBUS", "SIGINT", "SIGHUP"] as const;

export type ZipEmitFailure = {
  reason: keyof typeof TSPC_ZIP_EMIT_EXIT | (typeof otherFailures)[number];
  exitCode?: number;
  diagnosticCode?: number;
  checkedFiles?: number;
  fileId?: string;
  ioCode?: string;
  signal?: (typeof signals)[number];
};

export function isZipEmitFailure(value: unknown): value is ZipEmitFailure {
  return (
    isRecord(value) &&
    [...reasons, ...otherFailures].some((reason) => reason === value.reason) &&
    Object.keys(value).every((key) => {
      if (key === "reason") return true;
      if (key === "signal") return signals.some((signal) => signal === value.signal);
      if (key === "fileId")
        return typeof value.fileId === "string" && /^[a-f0-9]{12}$/.test(value.fileId);
      if (key === "ioCode")
        return [
          "ENOENT",
          "EACCES",
          "EPERM",
          "EIO",
          "EMFILE",
          "ENFILE",
          "ENOTDIR",
          "ELOOP",
          "EEXIST",
          "ENOSPC",
          "ENOMEM",
          "MODULE_NOT_FOUND",
        ].some((code) => code === value.ioCode);
      if (key === "exitCode") return Number.isSafeInteger(value[key]);
      const number = value[key];
      return (
        (key === "diagnosticCode" || key === "checkedFiles") &&
        typeof number === "number" &&
        Number.isSafeInteger(number) &&
        number >= 0
      );
    })
  );
}
