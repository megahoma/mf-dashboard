import { manifestZipUrl, type LocalApp } from "../../../entities/microfrontend/index.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { safeError } from "../../../shared/lib/logging.ts";
import { runShell } from "../../../shared/lib/shell.ts";
import { DiagnosticError } from "../../../shared/models/diagnostic-error.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import { dependencyRefetchCommand, refetchInstalled } from "./refetch.ts";
import { dependencyTypesTarget } from "./targets.ts";

export async function installRemoteTypes(
  consumer: LocalApp,
  remote: LocalApp["remotes"][number],
  manifestUrl: string,
  command: string,
  operations = { manifestZipUrl, refetchInstalled, runShell },
  log: LogContext = noLog,
  apps: readonly LocalApp[] = [consumer],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const started = Date.now();
  log.event("debug", "types.install.started", {
    consumer: consumer.name,
    remote: remote.name,
    manifestUrl,
  });
  let zipUrl: string;
  try {
    zipUrl = await operations.manifestZipUrl({
      appDir: consumer.folder,
      hostName: consumer.name,
      remoteName: remote.name,
      alias: remote.alias,
      manifestUrl,
      ...(signal && { signal }),
    });
  } catch (cause) {
    if (signal?.aborted && cause === signal.reason) throw cause;
    log.event("error", "types.install.failed", {
      consumer: consumer.name,
      remote: remote.name,
      reason: "manifest",
      ...safeError(cause),
    });
    if (cause instanceof DiagnosticError)
      throw new DiagnosticError(`unreachable dependency: ${remote.name}`, cause.details, { cause });
    throw new Error(`unreachable dependency: ${remote.name}`, { cause });
  }
  try {
    const installed = await operations.refetchInstalled({
      consumerFolder: consumer.folder,
      remoteAlias: remote.alias,
      typesFolder: consumer.typesFolder,
      url: zipUrl,
      command: dependencyRefetchCommand(command, consumer, remote, apps),
      beforeReplace: () => dependencyTypesTarget(consumer, remote, apps),
      log,
      ...(signal && { signal }),
      runCommand: async (command, cwd, timeoutMs) => {
        const started = Date.now();
        log.event("debug", "shell.started", { app: consumer.name, kind: "fetch" });
        const code = await operations.runShell(command, cwd, timeoutMs, undefined, signal);
        log.event("debug", "shell.completed", {
          app: consumer.name,
          kind: "fetch",
          code,
          durationMs: Date.now() - started,
        });
        if (code !== 0)
          log.event("error", "shell.failed", {
            app: consumer.name,
            kind: "fetch",
            reason: "shell-exit",
            exitCode: code,
            durationMs: Date.now() - started,
          });
        return code;
      },
    });
    log.event("debug", "types.install.completed", {
      consumer: consumer.name,
      remote: remote.name,
      durationMs: Date.now() - started,
    });
    return installed;
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    log.event("error", "types.install.failed", {
      consumer: consumer.name,
      remote: remote.name,
      reason: "installation",
      ...safeError(error),
    });
    throw error;
  }
}
