import { realpathSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { errorMessage } from "../../shared/lib/errors.ts";
import { resolveLogFields } from "../../shared/lib/logging.ts";
import { DiagnosticError } from "../../shared/models/diagnostic-error.ts";
import { LocatedError } from "../../shared/models/source-problem.ts";
import type { LogContext } from "../../shared/models/logging.ts";
import { checkedArchive, extractArchive, verifyArchiveBytes } from "./lib/archive.ts";
import {
  compareArchiveFiles,
  extractBoundedArchive,
  indexComparisonArchive,
  indexVerifiedArchive,
  matchesArchiveFiles,
} from "./lib/comparison-archive.ts";
import { resolveTypesPath, typesPathEscape, verifyOwnedTypesDirectory } from "./lib/destination.ts";
import { readInstalledEvidence, readCheckedInstalledEvidence } from "./lib/observe.ts";
import { sourceContains, sourceIdentity } from "./lib/sources.ts";
import type { EvidenceReply, EvidenceRequest } from "./models/evidence-worker-client.ts";

parentPort!.on("message", async (task: EvidenceRequest) => {
  const reply: EvidenceReply = { events: [] };
  const log: LogContext = {
    enabled: (level) => level !== "debug" || task.debug === true,
    operation() {
      return log;
    },
    event(level, event, fields) {
      reply.events.push({ level, event, fields: resolveLogFields(fields) });
    },
  };
  try {
    switch (task.kind) {
      case "sources":
        reply.value = sourceIdentity(task.folder, task.tsconfig, task.typesFolder, log, task.fresh);
        break;
      case "sources-for-file":
        reply.value = sourceIdentity(task.folder, task.tsconfig, task.typesFolder, log, task.file);
        break;
      case "contains":
        reply.value = sourceContains(task.folder, task.tsconfig, task.typesFolder, task.file);
        break;
      case "installed": {
        const { archive, destination, fresh, local, measureReads } = task;
        let matches = false;
        let matchesReadOnly: boolean | undefined;
        const inspect: Parameters<typeof readInstalledEvidence>[3] =
          archive && destination !== null
            ? (files, fingerprint) => {
                if (!local) {
                  matches = matchesArchiveFiles(destination, files, archive);
                } else if (fingerprint !== local.confirmedFingerprint) {
                  const compared = compareArchiveFiles(destination, files, archive, true);
                  matches = compared?.exact === true;
                  matchesReadOnly = compared !== undefined;
                }
              }
            : undefined;
        const evidence =
          fresh && destination !== null
            ? await readCheckedInstalledEvidence(destination, log, { inspect, measureReads })
            : readInstalledEvidence(destination, log, fresh, inspect, measureReads);
        reply.value = inspect
          ? { ...evidence, matches, ...(local && { matchesReadOnly }) }
          : evidence;
        break;
      }
      case "installed-retry":
        reply.value = await readCheckedInstalledEvidence(task.destination, log);
        break;
      case "archive": {
        const { bytes, appDir, staging } = task;
        if (!staging) {
          reply.value = await verifyArchiveBytes(
            bytes,
            appDir,
            task.buildIndex
              ? (folder, files) => indexVerifiedArchive(bytes, folder, files)
              : undefined,
            task.profileVerification ? log : undefined,
            task.buildIndex === true,
            task.sdkCheck,
          );
          break;
        }
        if (resolveTypesPath(realpathSync.native(appDir), staging.folder) !== staging.folder)
          throw typesPathEscape("staging directory changed during installation");
        if (task.bounded) {
          verifyOwnedTypesDirectory(staging);
          reply.value = await extractBoundedArchive(bytes, staging);
          break;
        }
        const archive = checkedArchive(
          Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          appDir,
        );
        verifyOwnedTypesDirectory(staging);
        reply.value = extractArchive(archive, staging.folder);
        break;
      }
      case "archive-comparison":
        reply.value = await indexComparisonArchive(task.bytes);
        break;
    }
  } catch (error) {
    reply.error = {
      message: errorMessage(error),
      code:
        error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : undefined,
      details: error instanceof DiagnosticError ? error.details : undefined,
      problems: error instanceof LocatedError ? error.problems : undefined,
    };
  }
  parentPort!.postMessage(reply);
});
