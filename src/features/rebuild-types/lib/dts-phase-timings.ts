import Module from "node:module";
import { performance } from "node:perf_hooks";
import { isRecord } from "../../../shared/lib/record.ts";
import {
  DTS_DEPENDENCY_SCAN_DIAGNOSTICS,
  DTS_PHASE_TIMINGS,
  DTS_PROGRAM_IO_OPERATIONS,
  dtsProgramIoField,
  type DtsPhaseTimings,
} from "../models/generate.ts";
import { createDtsReadProfile } from "./dts-read-overlap.ts";

const SDK_IMPLEMENTATION =
  /[\\/]@module-federation[\\/]dts-plugin[\\/]dist[\\/]expose-rpc(?:-[^\\/]+)?\.[cm]?js$/;

type ZipBuilder = {
  addLocalFolder(folder: string, ...args: unknown[]): unknown;
  writeZipPromise(...args: unknown[]): Promise<unknown>;
};

function canWrapGet(target: object, key: PropertyKey): boolean {
  const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
  return (
    descriptor?.configurable !== false ||
    ("value" in descriptor ? descriptor.writable === true : descriptor.get !== undefined)
  );
}

function replaceableZipMethod<Key extends keyof ZipBuilder>(
  zip: object,
  key: Key,
): ZipBuilder[Key] | undefined {
  for (let owner: object | null = zip; owner; owner = Reflect.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (!descriptor) continue;
    if (
      descriptor.writable !== true ||
      typeof descriptor.value !== "function" ||
      (owner !== zip && !Object.isExtensible(zip))
    )
      return;
    return descriptor.value as ZipBuilder[Key];
  }
}

export function observeDtsPhases(timings: DtsPhaseTimings, profileReadOverlap = false) {
  const readProfile = profileReadOverlap ? createDtsReadProfile() : undefined;
  // The host and the SDK worker share this monotonic clock.
  const now = () => Math.floor(Number(process.hrtime.bigint()) / 1e6);
  const markers: { compilerStartedAt?: number; zipFinishedAt?: number } = {};
  let startedAt: number | undefined;
  let compilerFinishedAt: number | undefined;
  let archivedFolder: string | undefined;
  let apiTypesFile: string | undefined;
  const fractionalMs: DtsPhaseTimings = {};
  const addDuration = (phase: keyof DtsPhaseTimings, duration: number) => {
    const elapsed = duration + (fractionalMs[phase] ?? 0);
    const rounded = Math.round(elapsed);
    fractionalMs[phase] = elapsed - rounded;
    timings[phase] = (timings[phase] ?? 0) + rounded;
  };
  const add = (phase: keyof DtsPhaseTimings, since: number) =>
    addDuration(phase, performance.now() - since);
  const prepPhase = (kind: "TsConfig" | "DependencyScan" | "Realpath") => {
    if (startedAt === undefined) return;
    if (markers.zipFinishedAt !== undefined) return `dts${kind}AfterZipMs` as const;
    if (markers.compilerStartedAt === undefined) return `dts${kind}BeforeCompilerMs` as const;
  };
  const measureSync = <T>(phase: keyof DtsPhaseTimings | undefined, run: () => T): T => {
    if (phase === undefined) return run();
    const since = performance.now();
    try {
      return run();
    } finally {
      add(phase, since);
    }
  };
  const measureDependencyScan = <T>(
    source: "dtsCreateProgram" | "dtsListFilesOnly",
    run: () => T,
    typescript?: Record<string, unknown>,
  ): T => {
    const phase = prepPhase("DependencyScan");
    if (phase !== "dtsDependencyScanBeforeCompilerMs") return measureSync(phase, run);
    const measured = () => {
      const since = performance.now();
      try {
        return run();
      } finally {
        const duration = performance.now() - since;
        addDuration(phase, duration);
        addDuration(`${source}Ms`, duration);
        const calls = `${source}Calls` as const;
        timings[calls] = (timings[calls] ?? 0) + 1;
      }
    };
    const sys = typescript?.sys;
    if (!isRecord(sys)) return measured();

    // The SDK uses the default compiler host. Observe its system methods only during this call.
    const restore: [string, PropertyDescriptor][] = [];
    try {
      for (const operation of DTS_PROGRAM_IO_OPERATIONS) {
        const descriptor = Object.getOwnPropertyDescriptor(sys, operation);
        if (
          !descriptor ||
          typeof descriptor.value !== "function" ||
          (!descriptor.configurable && !descriptor.writable)
        )
          continue;
        const original = descriptor.value as (...args: unknown[]) => unknown;
        const paths = new Set<string>();
        const uniqueCalls = dtsProgramIoField(operation, "UniquePaths");
        const repeatedCalls = dtsProgramIoField(operation, "RepeatedCalls");
        const uniqueMs = dtsProgramIoField(operation, "UniqueMs");
        const repeatedMs = dtsProgramIoField(operation, "RepeatedMs");
        Object.defineProperty(sys, operation, {
          ...descriptor,
          value: function (this: unknown, ...args: unknown[]) {
            const path = args[0];
            if (typeof path !== "string") return Reflect.apply(original, this, args);
            timings[repeatedCalls] ??= 0;
            timings[repeatedMs] ??= 0;
            const repeated = paths.has(path);
            if (!repeated) paths.add(path);
            const calls = repeated ? repeatedCalls : uniqueCalls;
            timings[calls] = (timings[calls] ?? 0) + 1;
            const since = performance.now();
            let result: unknown;
            try {
              result = Reflect.apply(original, this, args);
              return result;
            } finally {
              const duration = performance.now() - since;
              addDuration(repeated ? repeatedMs : uniqueMs, duration);
              if (operation === "readFile" && typeof result === "string")
                readProfile?.record(path, result, duration);
            }
          },
        });
        restore.push([operation, descriptor]);
      }
      return measured();
    } finally {
      for (const [operation, descriptor] of restore)
        Object.defineProperty(sys, operation, descriptor);
    }
  };
  const observeTypeScript = (dependency: unknown) => {
    if (!isRecord(dependency)) return dependency;
    // TypeScript 5 exposes these methods through read-only getters.
    const observed = Object.create(dependency);
    for (const [key, kind] of [
      ["readConfigFile", "TsConfig"],
      ["parseJsonConfigFileContent", "TsConfig"],
      ["createProgram", "DependencyScan"],
    ] as const) {
      const method = dependency[key];
      if (typeof method === "function") {
        Object.defineProperty(observed, key, {
          value: (...args: unknown[]) => {
            const run = () => Reflect.apply(method, dependency, args);
            return key === "createProgram"
              ? measureDependencyScan("dtsCreateProgram", run, dependency)
              : measureSync(prepPhase(kind), run);
          },
        });
      }
    }
    return observed;
  };
  const originalRequire = Module.prototype.require;
  const requireWithTimings: typeof originalRequire = function (this: Module, id) {
    const dependency = originalRequire.call(this, id);
    if (!SDK_IMPLEMENTATION.test(this.filename)) return dependency;
    if (id === "module" || id === "node:module") {
      return new Proxy(dependency as typeof Module, {
        get(target, property, receiver) {
          if (property !== "createRequire" || !canWrapGet(target, property))
            return Reflect.get(target, property, receiver);
          return (...args: Parameters<typeof Module.createRequire>) =>
            new Proxy(target.createRequire(...args), {
              apply(require, thisArg, requireArgs) {
                const loaded = Reflect.apply(require, thisArg, requireArgs);
                return requireArgs[0] === "typescript" && startedAt !== undefined
                  ? observeTypeScript(loaded)
                  : loaded;
              },
            });
        },
      });
    }
    if (id === "child_process" || id === "node:child_process") {
      return new Proxy(dependency as typeof import("node:child_process"), {
        get(target, property, receiver) {
          if (property !== "execFileSync" || !canWrapGet(target, property))
            return Reflect.get(target, property, receiver);
          return (...args: Parameters<typeof target.execFileSync>) => {
            const command = args[1];
            const kind = Array.isArray(command)
              ? command.includes("--showConfig")
                ? "TsConfig"
                : command.includes("--listFilesOnly")
                  ? "DependencyScan"
                  : undefined
              : undefined;
            const run = () => Reflect.apply(target.execFileSync, target, args);
            return kind === "DependencyScan"
              ? measureDependencyScan("dtsListFilesOnly", run)
              : measureSync(kind && prepPhase(kind), run);
          };
        },
      });
    }
    if (id === "fs" || id === "node:fs") {
      const fs = dependency as typeof import("node:fs");
      let realpathSync: typeof fs.realpathSync | undefined;
      let observedRealpath: typeof fs.realpathSync | undefined;
      return new Proxy(fs, {
        get(target, property, receiver) {
          if (
            (property !== "realpathSync" && property !== "writeFileSync") ||
            !canWrapGet(target, property)
          )
            return Reflect.get(target, property, receiver);
          if (property === "realpathSync") {
            const current = Reflect.get(target, property, receiver) as typeof fs.realpathSync;
            if (typeof current !== "function") return current;
            if (current === realpathSync) return observedRealpath;
            realpathSync = current;
            observedRealpath = new Proxy(current, {
              get(target, property, receiver) {
                const native: unknown = Reflect.get(target, property, receiver);
                if (
                  property !== "native" ||
                  typeof native !== "function" ||
                  !canWrapGet(target, property)
                )
                  return native;
                return (...args: Parameters<typeof target.native>) =>
                  measureSync(prepPhase("Realpath"), () => Reflect.apply(native, target, args));
              },
            });
            return observedRealpath;
          }
          return (...args: Parameters<typeof target.writeFileSync>) =>
            measureSync(
              startedAt !== undefined && apiTypesFile !== undefined && args[0] === apiTypesFile
                ? "dtsApiTypesWriteMs"
                : undefined,
              () => target.writeFileSync(...args),
            );
        },
      });
    }
    if (id === "adm-zip" && typeof dependency === "function") {
      return new Proxy(dependency, {
        construct(target, args, newTarget) {
          const zip = Reflect.construct(target, args, newTarget) as Partial<ZipBuilder>;
          if (args.length) return zip;
          const addLocalFolder = replaceableZipMethod(zip, "addLocalFolder");
          const writeZipPromise = replaceableZipMethod(zip, "writeZipPromise");
          if (!addLocalFolder || !writeZipPromise) return zip;
          let folder: string | undefined;
          let archiveStartedAt: number | undefined;
          zip.addLocalFolder = function (source, ...args) {
            if (startedAt !== undefined && archiveStartedAt === undefined) {
              folder = source;
              archiveStartedAt = performance.now();
              if (compilerFinishedAt !== undefined) {
                timings.dtsDeclarationsMs = Math.round(archiveStartedAt - compilerFinishedAt);
              }
            }
            return addLocalFolder.call(this, source, ...args);
          };
          zip.writeZipPromise = async function (...args) {
            try {
              const result = await writeZipPromise.apply(this, args);
              if (archiveStartedAt !== undefined && startedAt !== undefined) {
                archivedFolder = folder;
                const file = args[0];
                apiTypesFile =
                  typeof file === "string" && file.endsWith(".zip")
                    ? file.slice(0, -4) + ".d.ts"
                    : undefined;
                markers.zipFinishedAt = now();
              }
              return result;
            } finally {
              if (archiveStartedAt !== undefined) {
                timings.dtsCreateZipMs = Math.round(performance.now() - archiveStartedAt);
              }
            }
          };
          return zip;
        },
      });
    }
    if (id === "fs/promises" || id === "node:fs/promises") {
      return new Proxy(dependency as typeof import("node:fs/promises"), {
        get(target, property, receiver) {
          if ((property !== "cp" && property !== "rm") || !canWrapGet(target, property))
            return Reflect.get(target, property, receiver);
          if (property === "cp")
            return (...args: Parameters<typeof target.cp>) => {
              if (startedAt === undefined || markers.compilerStartedAt !== undefined)
                return target.cp(...args);
              const since = performance.now();
              return target.cp(...args).finally(() => add("dtsRemoteTypesCopyMs", since));
            };
          return (...args: Parameters<typeof target.rm>) => {
            if (
              startedAt === undefined ||
              archivedFolder === undefined ||
              args[0] !== archivedFolder
            )
              return target.rm(...args);
            const since = performance.now();
            return target.rm(...args).finally(() => add("dtsCleanupMs", since));
          };
        },
      });
    }
    return dependency;
  };
  // The SDK keeps these stages inside its CommonJS module. Observe only its own dependencies.
  Module.prototype.require = requireWithTimings;
  return {
    timings,
    markers,
    profileReadOverlap,
    readProfile: () =>
      markers.compilerStartedAt === undefined ? undefined : readProfile?.result(),
    start() {
      startedAt = now();
    },
    compilerStarted() {
      if (startedAt !== undefined) markers.compilerStartedAt ??= now();
    },
    compilerFinished() {
      if (startedAt !== undefined) compilerFinishedAt = performance.now();
    },
    async afterGenerate<T>(work: () => T | Promise<T>) {
      const since = performance.now();
      try {
        return await work();
      } finally {
        add("dtsAfterGenerateMs", since);
      }
    },
    workerReply(phases: unknown, workerMarkers: unknown, workerReads?: unknown) {
      if (startedAt === undefined) return;
      readProfile?.merge(workerReads);
      if (isRecord(phases)) {
        for (const phase of DTS_PHASE_TIMINGS) {
          const value = phases[phase];
          if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
            timings[phase] = (timings[phase] ?? 0) + value;
        }
      }
      if (!isRecord(workerMarkers)) return;
      const receivedAt = now();
      for (const key of ["compilerStartedAt", "zipFinishedAt"] as const) {
        const stamp = workerMarkers[key];
        const earliest =
          key === "zipFinishedAt" ? (markers.compilerStartedAt ?? startedAt) : startedAt;
        if (
          typeof stamp === "number" &&
          Number.isSafeInteger(stamp) &&
          stamp >= earliest &&
          stamp <= receivedAt
        )
          markers[key] ??= stamp;
      }
      if (markers.zipFinishedAt !== undefined)
        timings.dtsZipToWorkerReplyMs = receivedAt - markers.zipFinishedAt;
    },
    finish() {
      if (startedAt === undefined) return;
      if (markers.compilerStartedAt !== undefined)
        timings.dtsBeforeCompilerMs = markers.compilerStartedAt - startedAt;
      else {
        delete timings.dtsTsConfigBeforeCompilerMs;
        delete timings.dtsDependencyScanBeforeCompilerMs;
        for (const phase of DTS_DEPENDENCY_SCAN_DIAGNOSTICS) delete timings[phase];
        delete timings.dtsRealpathBeforeCompilerMs;
        delete timings.dtsRemoteTypesCopyMs;
      }
      if (markers.zipFinishedAt !== undefined)
        timings.dtsAfterZipMs = now() - markers.zipFinishedAt;
      startedAt = undefined;
    },
    stop() {
      if (Module.prototype.require === requireWithTimings)
        Module.prototype.require = originalRequire;
    },
  };
}
