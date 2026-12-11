import { REASONS, STAGES } from "../config/diagnostic-error.ts";
import type { DiagnosticDetails } from "./diagnostic-error-types.ts";

// Only errors created by this module carry structured diagnostic context.
export class DiagnosticError extends Error {
  readonly details: Readonly<DiagnosticDetails>;

  constructor(message: string, details: DiagnosticDetails, options?: ErrorOptions) {
    super(message, options);
    const { npxReplyLines, npxEndLine } = details;
    const hasNpxReplyShape =
      details.reason === "parallel-output" &&
      details.parallelCheck === "npx-path-reply" &&
      typeof npxReplyLines === "number" &&
      Number.isSafeInteger(npxReplyLines) &&
      npxReplyLines >= 0 &&
      typeof npxEndLine === "number" &&
      Number.isSafeInteger(npxEndLine) &&
      npxEndLine >= 0 &&
      npxEndLine <= npxReplyLines;
    this.details = Object.freeze({
      stage: details.stage,
      reason: details.reason,
      status: details.status,
      timeoutMs: details.timeoutMs,
      exitCode: details.exitCode,
      parallelCheck:
        details.reason === "parallel-output" &&
        typeof details.parallelCheck === "string" &&
        /^[a-z\d-]{1,80}$/.test(details.parallelCheck)
          ? details.parallelCheck
          : undefined,
      errorCode:
        details.reason === "parallel-output" &&
        typeof details.errorCode === "string" &&
        /^[A-Z0-9_]{1,40}$/.test(details.errorCode)
          ? details.errorCode
          : undefined,
      ...(hasNpxReplyShape && { npxReplyLines, npxEndLine }),
    });
  }
}

export function diagnosticFields(error: unknown): Partial<DiagnosticDetails> {
  if (!(error instanceof DiagnosticError)) return {};
  const {
    stage,
    reason,
    status,
    timeoutMs,
    exitCode,
    parallelCheck,
    errorCode,
    npxReplyLines,
    npxEndLine,
  } = error.details;
  return {
    stage: STAGES.includes(stage) ? stage : undefined,
    reason: REASONS.includes(reason) ? reason : undefined,
    status:
      typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : undefined,
    timeoutMs:
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? timeoutMs
        : undefined,
    exitCode: typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : undefined,
    parallelCheck,
    errorCode,
    npxReplyLines,
    npxEndLine,
  };
}
