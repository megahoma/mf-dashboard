import childProcess, {
  type ExecFileOptionsWithStringEncoding,
  type ForkOptions,
} from "node:child_process";
import { statSync, writeSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import type {
  SdkDeclarationCheck,
  SdkDeclarationProject,
} from "../../../entities/federated-types/models/install.ts";
import { errorMessage } from "../../../shared/lib/errors.ts";
import { LocatedError, type SourceProblem } from "../../../shared/models/source-problem.ts";
import type { CompilerMeasurements } from "../models/generate.ts";
import { observeDtsPhases } from "./dts-phase-timings.ts";
import { sdkDeclarationProject } from "./sdk-project.ts";

export const COMPILER_OUTPUT_LIMIT = 1024 * 1024;
const SDK_WORKER = /^fork-generate-dts\.[cm]?js$/;
const OBSERVE_SDK_WORKER = "MF_DASHBOARD_OBSERVE_SDK_COMPILER";
const OBSERVE_SDK_PROJECT = "MF_DASHBOARD_OBSERVE_SDK_PROJECT";
const PROFILE_SDK_PHASES = "MF_DASHBOARD_PROFILE_SDK_PHASES";
const PROFILE_SDK_READ_OVERLAP = "MF_DASHBOARD_PROFILE_SDK_READ_OVERLAP";
const SDK_COMPILER_PROJECT =
  /[\\/]node_modules[\\/]\.federation[\\/]tsconfig\.[0-9a-f]{32}\.json$/i;

export function compilerProblems(output: string, cwd: string): SourceProblem[] {
  const problems = new Map<string, SourceProblem>();
  for (const text of stripVTControlCharacters(output.slice(0, COMPILER_OUTPUT_LIMIT)).split(
    /\r?\n/,
  )) {
    const match =
      /^(.+)\((\d+),(\d+)\): error (TS\d+): (.+)$/.exec(text) ??
      /^(.+):(\d+):(\d+) - error (TS\d+): (.+)$/.exec(text);
    if (!match) continue;
    const [, name, line, column, code, message] = match;
    const file = path.resolve(cwd, name);
    // The SDK can report the same option error in the source and its generated project file.
    if (SDK_COMPILER_PROJECT.test(file)) continue;
    try {
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    } catch {
      continue;
    }
    const problem = { file, line: Number(line), column: Number(column), code, message };
    if (
      !Number.isSafeInteger(problem.line) ||
      problem.line < 1 ||
      !Number.isSafeInteger(problem.column) ||
      problem.column < 1
    )
      continue;
    problems.set(JSON.stringify(problem), problem);
    if (problems.size === 200) break;
  }
  return [...problems.values()];
}

function observeCompiler(
  receive: (problems: SourceProblem[]) => void,
  recordCompilerProcessMs: CompilerMeasurements["recordProcessMs"],
  dtsProfile?: CompilerMeasurements["dtsProfile"],
  capture?: Pick<SdkDeclarationCheck, "project">,
): () => void {
  // The SDK wraps execFile failures and drops their output. Capture it in the per-app process.
  const original = childProcess.execFile;
  const run = promisify(original);
  const wrapped = original.bind(childProcess) as typeof original;
  Object.defineProperty(wrapped, promisify.custom, {
    value: (file: string, args: string[], options: ExecFileOptionsWithStringEncoding) => {
      const project = Array.isArray(args) ? args.lastIndexOf("--project") : -1;
      const isSdkProject = project >= 0 && SDK_COMPILER_PROJECT.test(args[project + 1] ?? "");
      if (isSdkProject && capture) {
        const cwd = options?.cwd;
        capture.project = sdkDeclarationProject(
          args[project + 1],
          args.slice(1, project),
          cwd instanceof URL ? fileURLToPath(cwd) : cwd,
        );
      }
      const started = isSdkProject ? performance.now() : undefined;
      if (isSdkProject) dtsProfile?.compilerStarted();
      const execution = run(file, args, options);
      if (project < 0) return execution;
      const timed =
        started === undefined
          ? execution
          : execution.then(
              (result) => {
                dtsProfile?.compilerFinished();
                recordCompilerProcessMs(Math.round(performance.now() - started));
                return result;
              },
              (error: unknown) => {
                recordCompilerProcessMs(Math.round(performance.now() - started));
                throw error;
              },
            );
      const observed = timed.catch((error: unknown) => {
        const cwd = options?.cwd;
        const failure = error as { stdout?: unknown; stderr?: unknown } | null;
        const output = [failure?.stdout, failure?.stderr]
          .map((value) =>
            typeof value === "string" || Buffer.isBuffer(value) ? String(value) : "",
          )
          .join("\n");
        const problems = compilerProblems(
          output,
          cwd instanceof URL ? fileURLToPath(cwd) : (cwd ?? process.cwd()),
        );
        if (problems.length) receive(problems);
        throw error;
      });
      return Object.assign(observed, { child: execution.child });
    },
  });
  childProcess.execFile = wrapped;
  return () => {
    childProcess.execFile = original;
  };
}

export function observeSdkWorker(): boolean {
  const timingFd = Number(process.env[OBSERVE_SDK_WORKER]);
  if (
    !Number.isSafeInteger(timingFd) ||
    timingFd < 3 ||
    !SDK_WORKER.test(path.basename(process.argv[1] ?? "")) ||
    !process.send
  )
    return false;
  let problems: SourceProblem[] | undefined;
  let compilerProcessMs: number | undefined;
  const capture: Pick<SdkDeclarationCheck, "project"> | undefined =
    process.env[OBSERVE_SDK_PROJECT] === "1" ? {} : undefined;
  const dtsObserver =
    process.env[PROFILE_SDK_PHASES] === "1"
      ? observeDtsPhases({}, process.env[PROFILE_SDK_READ_OVERLAP] === "1")
      : undefined;
  dtsObserver?.start();
  observeCompiler(
    (errors) => {
      problems = errors;
    },
    (durationMs) => {
      compilerProcessMs = (compilerProcessMs ?? 0) + durationMs;
      try {
        writeSync(timingFd, `${compilerProcessMs}\n`);
      } catch {
        // The SDK reply can still carry the timing if the pipe is unavailable.
      }
    },
    dtsObserver,
    capture,
  );
  const send = process.send;
  process.send = ((message: unknown, ...args: unknown[]) => {
    const reply =
      (problems || compilerProcessMs !== undefined || dtsObserver) &&
      message &&
      typeof message === "object"
        ? {
            ...message,
            ...(capture?.project && { mfDashboardSdkProject: capture.project }),
            ...(problems && { mfDashboardCompilerProblems: problems }),
            ...(compilerProcessMs !== undefined && {
              mfDashboardCompilerProcessMs: compilerProcessMs,
            }),
            ...(dtsObserver && {
              mfDashboardDtsPhases: dtsObserver.timings,
              mfDashboardDtsMarkers: dtsObserver.markers,
              mfDashboardDtsReads: dtsObserver.readProfile(),
            }),
          }
        : message;
    return Reflect.apply(send, process, [reply, ...args]);
  }) as typeof send;
  return true;
}

export async function captureCompilerProblems<T>(
  compiler: CompilerMeasurements,
  sdkCheck: SdkDeclarationCheck | undefined,
  work: () => Promise<T>,
): Promise<T> {
  let problems: SourceProblem[] = [];
  const capture = sdkCheck?.entries.length ? sdkCheck : undefined;
  const stop = observeCompiler(
    (errors) => {
      problems = errors;
    },
    compiler.recordProcessMs,
    compiler.dtsProfile,
    capture,
  );
  const fork = childProcess.fork;
  // The SDK can put compilation in another child. Decorate its existing IPC reply so its RPC protocol stays intact.
  childProcess.fork = ((
    module: string | URL,
    args?: readonly string[] | ForkOptions,
    options?: ForkOptions,
  ) => {
    const file = module instanceof URL ? fileURLToPath(module) : module;
    const argv = Array.isArray(args) ? args : [];
    const settings = (Array.isArray(args) ? options : (args ?? options)) as ForkOptions | undefined;
    if (!SDK_WORKER.test(path.basename(file))) return fork(module, argv, settings);
    const observer =
      typeof __dirname === "string"
        ? pathToFileURL(path.join(__dirname, "generate-process.js"))
        : new URL("../generate-process.ts", import.meta.url);
    const inherited = settings?.stdio;
    const stream =
      typeof inherited === "string" ? inherited : settings?.silent ? "pipe" : "inherit";
    const stdio = Array.isArray(inherited)
      ? [...inherited]
      : [stream, stream, stream, "ipc" as const];
    // The SDK consumes the first IPC message as its RPC reply.
    const timingFd = Math.max(stdio.length, 3);
    stdio[timingFd] = "pipe";
    const child = fork(module, argv, {
      ...settings,
      stdio,
      execArgv: [...(settings?.execArgv ?? process.execArgv), "--import", observer.href],
      env: {
        ...(settings?.env ?? process.env),
        [OBSERVE_SDK_WORKER]: String(timingFd),
        [OBSERVE_SDK_PROJECT]: capture ? "1" : "0",
        [PROFILE_SDK_PHASES]: compiler.dtsProfile ? "1" : "0",
        [PROFILE_SDK_READ_OVERLAP]: compiler.dtsProfile?.profileReadOverlap ? "1" : "0",
      },
    });
    let reportedMs: number | undefined;
    const reportTiming = (durationMs: unknown) => {
      if (
        typeof durationMs === "number" &&
        Number.isSafeInteger(durationMs) &&
        durationMs >= 0 &&
        (reportedMs === undefined || durationMs > reportedMs)
      ) {
        compiler.recordProcessMs(durationMs - (reportedMs ?? 0));
        reportedMs = durationMs;
      }
    };
    const timings = child.stdio[timingFd];
    if (timings && "read" in timings) {
      const lines = createInterface({ input: timings });
      lines.on("line", (line) => {
        if (/^\d+$/.test(line)) reportTiming(Number(line));
      });
      lines.on("error", () => lines.close());
    }
    child.prependOnceListener(
      "message",
      (
        message: {
          mfDashboardCompilerProblems?: SourceProblem[];
          mfDashboardSdkProject?: SdkDeclarationProject;
          mfDashboardCompilerProcessMs?: number;
          mfDashboardDtsPhases?: unknown;
          mfDashboardDtsMarkers?: unknown;
          mfDashboardDtsReads?: unknown;
        } | null,
      ) => {
        if (message?.mfDashboardCompilerProblems?.length)
          problems = message.mfDashboardCompilerProblems;
        if (capture && message?.mfDashboardSdkProject)
          capture.project = message.mfDashboardSdkProject;
        reportTiming(message?.mfDashboardCompilerProcessMs);
        compiler.dtsProfile?.workerReply(
          message?.mfDashboardDtsPhases,
          message?.mfDashboardDtsMarkers,
          message?.mfDashboardDtsReads,
        );
      },
    );
    return child;
  }) as typeof fork;
  try {
    return await work();
  } catch (error) {
    if (problems.length) throw new LocatedError(errorMessage(error), problems, { cause: error });
    throw error;
  } finally {
    childProcess.fork = fork;
    stop();
  }
}
