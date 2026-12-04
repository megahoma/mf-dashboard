import { performance } from "node:perf_hooks";
import { errorMessage } from "../../shared/lib/errors.ts";
import { isRecord } from "../../shared/lib/record.ts";
import { DiagnosticError } from "../../shared/models/diagnostic-error.ts";
import { LocatedError } from "../../shared/models/source-problem.ts";
import { observeSdkWorker } from "./lib/compiler-problems.mts";
import { observeDtsPhases } from "./lib/dts-phase-timings.ts";
import { generateTypesOnDisk } from "./lib/generate-on-disk.ts";
import { archiveVerificationLog } from "./lib/generated-zip.ts";
import { claimPublication, PUBLICATION_FD } from "./lib/publication-lock.ts";
import {
  emptyGenerationPhaseTimings,
  GENERATION_REGISTRY_ENV,
  type GenerationMessage,
  type GenerationReply,
  type GenerationRequest,
  type MeasureGenerationPhase,
} from "./models/generate.ts";

let lastPublicationRequest = 0;

function requestPublication(): Promise<void> {
  const requestId = ++lastPublicationRequest;
  return new Promise((resolve, reject) => {
    const onDecision = (message: unknown) => {
      if (
        !isRecord(message) ||
        message.kind !== "mf-dashboard.publish-decision" ||
        message.requestId !== requestId
      )
        return;
      process.off("message", onDecision);
      if (typeof message.error === "string") reject(new Error(message.error));
      else resolve();
    };
    process.on("message", onDecision);
    process.send!(
      { kind: "mf-dashboard.before-publish", requestId } satisfies GenerationMessage,
      (error) => {
        if (!error) return;
        process.off("message", onDecision);
        reject(error);
      },
    );
  });
}

function finishPublication(error?: string, keepRecovery?: boolean): Promise<void> {
  return new Promise((resolve) => {
    process.send!(
      {
        kind: "mf-dashboard.publication-finished",
        error,
        keepRecovery,
      } satisfies GenerationMessage,
      () => resolve(),
    );
  });
}

async function generate(input: GenerationRequest & { captureDirectory?: string }) {
  process.setSourceMapsEnabled(true);
  const timings = emptyGenerationPhaseTimings();
  const dtsObserver = input.profileGeneration
    ? observeDtsPhases(timings, input.profileReadOverlap)
    : undefined;
  const progressPhases = Object.keys(timings);
  const progress = (activePhase?: keyof typeof timings) => {
    process.send!(
      {
        kind: "mf-dashboard.generation-progress",
        timings,
        activePhase,
      } satisfies GenerationMessage,
      () => {},
    );
  };
  const measure: MeasureGenerationPhase = async (phase, work) => {
    const startedAt = performance.now();
    const reportsProgress = progressPhases.includes(phase);
    if (reportsProgress) progress(phase);
    try {
      return await work();
    } finally {
      timings[phase] = (timings[phase] ?? 0) + Math.round(performance.now() - startedAt);
      if (reportsProgress) progress();
    }
  };
  let reply: GenerationReply;
  try {
    const registry = process.env[GENERATION_REGISTRY_ENV];
    // Rslib resolves the fixed dotenv helper before applying project environment variables.
    if (input.bundler !== "rslib" && input.env) Object.assign(process.env, input.env);
    reply = {
      kind: "mf-dashboard.generation-reply",
      result: await generateTypesOnDisk(
        input,
        measure,
        {
          recordProcessMs(durationMs) {
            timings.compilerProcessMs = (timings.compilerProcessMs ?? 0) + durationMs;
            process.send!(
              {
                kind: "mf-dashboard.compiler-timing",
                compilerProcessMs: timings.compilerProcessMs,
              } satisfies GenerationMessage,
              () => {},
            );
          },
          dtsProfile: dtsObserver,
        },
        registry,
        {
          request: requestPublication,
          claim: () => claimPublication(PUBLICATION_FD, "write"),
          finish: finishPublication,
        },
        input.captureDirectory,
        input.profileGeneration
          ? archiveVerificationLog((profile) => {
              process.send!(
                { kind: "mf-dashboard.zip-verification", profile } satisfies GenerationMessage,
                () => {},
              );
            })
          : undefined,
      ),
      timings,
      dtsReadProfile: dtsObserver?.readProfile(),
    };
  } catch (error) {
    reply = {
      kind: "mf-dashboard.generation-reply",
      error: errorMessage(error),
      details: error instanceof DiagnosticError ? error.details : undefined,
      problems: error instanceof LocatedError ? error.problems : undefined,
      timings,
    };
  } finally {
    dtsObserver?.stop();
  }
  process.send!(reply, (error) => process.exit(error || "error" in reply ? 1 : 0));
}

if (!observeSdkWorker()) {
  process.once("disconnect", () => process.exit(1));
  process.once("message", generate);
}
