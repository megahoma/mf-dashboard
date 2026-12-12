import { execFileSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { verifyGeneratedArchiveAsync } from "../../../entities/federated-types/lib/evidence-worker-client.mts";
import {
  ARCHIVE_VERIFY_PROFILE_EVENT,
  type SdkDeclarationCheck,
} from "../../../entities/federated-types/models/install.ts";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { errorMessage } from "../../../shared/lib/errors.ts";
import { resolveLogFields } from "../../../shared/lib/logging.ts";
import { fileRevision, hasZipPrefix } from "../../../shared/lib/zip.ts";
import type { LogContext, LogFields } from "../../../shared/models/logging.ts";
import type {
  LocalGeneratedZip,
  MeasureGenerationPhase,
  PreparedGeneratedZip,
  PublicationGate,
} from "../models/generate.ts";
import type { CompilerRemoteOptions } from "../models/compiler-inputs.ts";
import {
  OUTPUT_RECOVERY_RECORD,
  outputRecoveryPrefix,
  discardOutputRecovery,
} from "./publication-lock.ts";

const apiReadFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

export function zipRevision(zipPath: string): string | null {
  const stat = statSync(zipPath, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`types ZIP path is not a file: ${zipPath}`);
  return fileRevision(stat);
}

function apiFileStat(file: string): BigIntStats | null | undefined {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isFile()) return stat;
  } catch {
    // Without a known revision a direct build cannot prove it wrote the declaration.
  }
}

function preserveOutputPermissions(file: string, previous: BigIntStats | null | undefined): void {
  if (!previous) return;
  const generated = lstatSync(file, { bigint: true });
  if (!generated.isFile()) throw new Error(`Generated types output is not a file: ${file}`);
  if (generated.uid !== previous.uid || generated.gid !== previous.gid)
    chownSync(file, Number(previous.uid), Number(previous.gid));
  const permissions = previous.mode & 0o777n;
  if ((generated.mode & 0o777n) !== permissions) chmodSync(file, Number(permissions));
}

function tryBackupLink(file: string, backup: string): boolean {
  try {
    linkSync(file, backup);
    return true;
  } catch (error) {
    if (
      !["EACCES", "EPERM", "ENOTSUP", "ENOSYS", "EXDEV"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
    return false;
  }
}

function apiTypesRevision(file: string): string | null | undefined {
  const stat = apiFileStat(file);
  return stat ? fileRevision(stat) : stat;
}

function sameApiMetadata(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid
  );
}

function sameApiRevision(a: BigIntStats, b: BigIntStats | null | undefined): boolean {
  return Boolean(b && a.nlink === b.nlink && a.ctimeNs === b.ctimeNs && sameApiMetadata(a, b));
}

const metadataOptions = { timeout: 5000, windowsHide: true };

function darwinPermissions(file: string) {
  const listing = execFileSync("/bin/ls", ["-lebdnO", "--", file], metadataOptions);
  const end = listing.indexOf(0x0a);
  const flags = /^\S+\s+\d+\s+\d+\s+\d+\s+(\S+)/.exec(
    listing.subarray(0, end).toString("utf8"),
  )?.[1];
  if (end !== -1 && flags !== undefined) return { flags, acl: listing.subarray(end + 1) };
}

function hasCustomOutputMetadata(file: string): boolean {
  try {
    if (process.platform === "darwin") {
      const permissions = darwinPermissions(file);
      if (!permissions || permissions.flags !== "-" || permissions.acl.length) return true;
      const attrs = execFileSync("/usr/bin/xattr", ["--", file], metadataOptions).toString();
      return attrs
        .trim()
        .split("\n")
        .some((name) => name && name !== "com.apple.provenance");
    }
    if (process.platform === "linux") {
      const acl = execFileSync("getfacl", ["-s", "-c", "-n", "--", file], metadataOptions);
      return (
        acl.length > 0 ||
        execFileSync("getfattr", ["-d", "-m", "-", "--", file], metadataOptions).length > 0
      );
    }
    return true;
  } catch {
    // Let the SDK preserve existing metadata when access rules cannot be inspected.
    return true;
  }
}

function declarationSecurityMetadata(file: string): string | undefined {
  switch (process.platform) {
    case "darwin": {
      const permissions = darwinPermissions(file);
      if (!permissions) return;
      const attributes = execFileSync("/usr/bin/xattr", ["-lx", "--", file], metadataOptions);
      return JSON.stringify([
        permissions.flags,
        permissions.acl.toString("base64"),
        attributes.toString("base64"),
      ]);
    }
    case "linux": {
      const acl = execFileSync("getfacl", ["-c", "-n", "--", file], metadataOptions);
      const attributes = execFileSync(
        "getfattr",
        ["--absolute-names", "-d", "-m", "-", "-e", "hex", "--", file],
        metadataOptions,
      );
      return JSON.stringify([acl.toString("base64"), attributes.toString("base64")]);
    }
  }
}

function linkedApiSnapshot(
  file: string,
): { stat: BigIntStats; hash: string; securityMetadata: string } | undefined {
  try {
    const fd = openSync(file, apiReadFlags);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) return;
      const securityMetadata = declarationSecurityMetadata(file);
      if (securityMetadata === undefined) return;
      const hash = sha256(readFileSync(fd));
      if (sameApiRevision(stat, apiFileStat(file))) return { stat, hash, securityMetadata };
    } finally {
      closeSync(fd);
    }
  } catch {
    // Without a stable content snapshot the original revision must match exactly.
  }
}

async function readApiTypesHash(file: string) {
  const revision = apiTypesRevision(file);
  if (!revision) return;
  const bytes = await readFile(file).catch(() => undefined);
  if (bytes && apiTypesRevision(file) === revision) return sha256(bytes);
}

export function archiveVerificationLog(record: (profile: LogFields) => void): LogContext {
  const log: LogContext = {
    enabled: (level) => level === "debug",
    operation: () => log,
    event(_level, event, fields) {
      if (event !== ARCHIVE_VERIFY_PROFILE_EVENT) return;
      const profile = resolveLogFields(fields);
      if (profile) record(profile);
    },
  };
  return log;
}

export async function readTypesZip(
  zipPath: string,
  verifyIn?: string,
  buildArchiveIndex?: true,
  archiveLog?: LogContext,
  sdkCheck?: SdkDeclarationCheck,
): Promise<LocalGeneratedZip | null> {
  if (zipRevision(zipPath) == null) return null;
  const bytes = await readFile(zipPath);
  if (!hasZipPrefix(bytes)) return null;
  const archiveIndex = verifyIn
    ? await verifyGeneratedArchiveAsync(
        bytes,
        verifyIn,
        buildArchiveIndex,
        archiveLog,
        undefined,
        archiveLog && true,
        sdkCheck,
      )
    : undefined;
  return { zipPath, zipHash: sha256(bytes), ...(archiveIndex && { archiveIndex }) };
}

export async function generatedZip(
  zipPath: string,
  before: string | null,
  appDir: string,
  buildArchiveIndex?: true,
  archiveLog?: LogContext,
  sdkCheck?: SdkDeclarationCheck,
): Promise<LocalGeneratedZip> {
  if (before !== null && before === zipRevision(zipPath))
    throw new Error(`generation did not write the types ZIP: ${zipPath}`);
  const zip = await readTypesZip(zipPath, appDir, buildArchiveIndex, archiveLog, sdkCheck);
  if (!zip) throw new Error(`generated types ZIP is missing or invalid: ${zipPath}`);
  return zip;
}

export function repairCompilerReplay(
  error: unknown,
  configDirectory: string,
  tsConfigPath: string,
  originalConfig: string,
  staged: boolean,
): unknown {
  const message = errorMessage(error);
  const args = /^args: (.+)$/m.exec(message)?.[1];
  if (!message.includes("#TYPE-001") || !args) return error;
  try {
    const command = (JSON.parse(args) as { cmd?: string }).cmd;
    const argument = command?.match(/ --project (.+)$/)?.[1];
    if (!argument) throw new Error("Compiler project path unavailable");
    const file = argument.startsWith('"') ? String(JSON.parse(argument)) : argument;
    if (
      !path.isAbsolute(file) ||
      realpathSync.native(path.dirname(file)) !== realpathSync.native(configDirectory) ||
      !/^tsconfig\.[a-f\d]{32}\.json$/.test(path.basename(file))
    )
      throw new Error("Unexpected compiler project path");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unexpected compiler project file");
    const config = JSON.parse(readFileSync(file, "utf8"));
    if (config.extends !== tsConfigPath) throw new Error("Unexpected compiler project base");
    config.extends = originalConfig;
    // Replay diagnostics without putting new files in the removed staging tree.
    if (staged) {
      const outDir = `${file}.output`;
      Object.assign(config.compilerOptions, {
        outDir,
        declarationDir: outDir,
        tsBuildInfoFile: `${file}.tsbuildinfo`,
      });
    }
    writeFileSync(file, JSON.stringify(config));
    return error;
  } catch {
    return new Error(
      message
        .split(/\r?\n/)
        .filter((line) => !line.startsWith("args: "))
        .join("\n")
        .replace(" Execute the below cmd to reproduce and fix the error.", ""),
      { cause: error },
    );
  }
}

export function stageTypesOutput(
  remote: CompilerRemoteOptions,
  zipPath: string,
  appDir: string,
  readAssets: (options: CompilerRemoteOptions) => { zipTypesPath: string; apiTypesPath: string },
  verifyBuildConfig: () => void,
  registry?: string,
  publication?: PublicationGate,
) {
  // Keep the SDK's in-place writes on platforms where we cannot inspect file ACLs.
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const parent = path.dirname(zipPath);
  const typesFolder = path.basename(zipPath, ".zip");
  if (remote.typesFolder && remote.typesFolder !== typesFolder) return;
  const apiPath = remote.generateAPITypes ? path.join(parent, `${typesFolder}.d.ts`) : undefined;
  const original = readAssets(remote);
  if (original.zipTypesPath !== zipPath || (apiPath && original.apiTypesPath !== apiPath)) return;
  const originalZipStat = lstatSync(zipPath, { bigint: true, throwIfNoEntry: false });
  if (originalZipStat && (!originalZipStat.isFile() || originalZipStat.nlink > 1n)) return;
  const originalZip = originalZipStat ? fileRevision(originalZipStat) : null;
  let apiStat = apiPath ? apiFileStat(apiPath) : null;
  let linkedApi: ReturnType<typeof linkedApiSnapshot>;
  // Staging can replace a linked declaration without writing through its recovery link.
  if (apiPath && apiStat && apiStat.nlink > 1n) {
    linkedApi = linkedApiSnapshot(apiPath);
    apiStat = linkedApi?.stat ?? apiFileStat(apiPath);
  }
  const originalApi = apiStat;
  if (originalApi === undefined) return;
  if (originalZipStat && hasCustomOutputMetadata(zipPath)) return;
  if (apiPath && originalApi && hasCustomOutputMetadata(apiPath)) return;
  function verifyOriginalApi(): BigIntStats | null {
    if (!apiPath) return null;
    const current = apiFileStat(apiPath);
    if (current === null && originalApi === null) return null;
    if (current && sameApiRevision(current, originalApi)) return current;
    // Unlinking a recovery copy changes ctime even if the declaration is unchanged.
    if (
      linkedApi &&
      originalApi &&
      current &&
      current.nlink < originalApi.nlink &&
      sameApiMetadata(current, originalApi)
    ) {
      const snapshot = linkedApiSnapshot(apiPath);
      if (
        snapshot &&
        snapshot.stat.nlink < originalApi.nlink &&
        sameApiMetadata(snapshot.stat, originalApi) &&
        snapshot.securityMetadata === linkedApi.securityMetadata &&
        snapshot.hash === linkedApi.hash
      )
        return snapshot.stat;
    }
    throw new Error("Types output changed during generation");
  }
  mkdirSync(parent, { recursive: true });
  const directory = registry
    ? path.join(parent, `.mf-stage-${path.basename(registry)}`)
    : mkdtempSync(path.join(parent, ".mf-stage-"));
  if (registry) {
    // Record ownership before mkdir so a killed generator cannot leave an untracked directory.
    writeFileSync(path.join(registry, "output"), directory, { flag: "wx" });
    mkdirSync(directory, { mode: 0o700 });
  }
  let recovery: string | undefined;
  let keepRecovery = false;
  const dispose = () => {
    if (!registry && recovery && !keepRecovery) discardOutputRecovery(recovery);
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const work = mkdtempSync(path.join(directory, ".mf-work-"));
    const tsConfigPath = path.join(work, "tsconfig.json");
    const originalConfig = path.resolve(
      remote.context ?? appDir,
      remote.tsConfigPath ?? "tsconfig.json",
    );
    writeFileSync(
      tsConfigPath,
      JSON.stringify({
        extends: originalConfig,
        compilerOptions: { tsBuildInfoFile: path.join(work, "compiler.tsbuildinfo") },
      }),
    );
    // Keep the SDK output directory so its source discovery still excludes the original outputs.
    const options = {
      ...remote,
      typesFolder: path.join(path.basename(directory), typesFolder),
      tsConfigPath,
    };
    const staged = readAssets(options);
    if (
      staged.zipTypesPath !== path.join(directory, path.basename(zipPath)) ||
      (apiPath && staged.apiTypesPath !== path.join(directory, path.basename(apiPath)))
    ) {
      dispose();
      return;
    }
    return {
      directory,
      options,
      dispose,
      repairReplay(error: unknown, configDirectory: string, emitPath = tsConfigPath): unknown {
        return repairCompilerReplay(error, configDirectory, emitPath, originalConfig, true);
      },
      async preparePublication(
        measure: MeasureGenerationPhase,
        buildArchiveIndex?: true,
        archiveLog?: LogContext,
      ): Promise<PreparedGeneratedZip> {
        const generated = await generatedZip(
          staged.zipTypesPath,
          null,
          appDir,
          buildArchiveIndex,
          archiveLog,
        );
        const apiHash = apiPath ? await readApiTypesHash(staged.apiTypesPath) : undefined;
        if (apiPath && !apiHash)
          throw new Error(`generated API declaration is missing or unreadable: ${apiPath}`);
        preserveOutputPermissions(staged.zipTypesPath, originalZipStat);
        if (apiPath) preserveOutputPermissions(staged.apiTypesPath, originalApi);
        let apiBackup: string | undefined;
        if (apiPath && originalApi !== null) {
          recovery = mkdtempSync(outputRecoveryPrefix(directory));
          try {
            if (registry)
              writeFileSync(path.join(registry, OUTPUT_RECOVERY_RECORD), recovery, { flag: "wx" });
            apiBackup = path.join(recovery, "previous-api.d.ts");
          } catch (cause) {
            discardOutputRecovery(recovery);
            recovery = undefined;
            throw cause;
          }
        }
        return { ...generated, zipPath, publish };
        async function publish(verifyInputs: () => Promise<void>): Promise<LocalGeneratedZip> {
          await publication?.request();
          const checkApi = () =>
            measure("zipMs", () => measure("zipPrepareMs", async () => verifyOriginalApi()));
          let checked = await checkApi();
          while (true) {
            // A reread of the declaration can outlast the parent's installed-types check.
            if (checked && originalApi && checked.nlink < originalApi.nlink)
              await publication?.request();
            await verifyInputs();
            verifyBuildConfig();
            if (zipRevision(zipPath) !== originalZip)
              throw new Error("Types output changed during generation");
            const current = apiPath ? apiFileStat(apiPath) : null;
            if (
              (current === null && checked === null) ||
              (current && sameApiRevision(current, checked))
            )
              break;
            // If a link disappeared during verification, check the API again before the inputs.
            if (!current || !checked || current.nlink >= checked.nlink)
              throw new Error("Types output changed during generation");
            const updated = await checkApi();
            if (!updated || updated.nlink >= checked.nlink)
              throw new Error("Types output changed during generation");
            checked = updated;
          }
          return measure("zipMs", () =>
            measure("zipPublishMs", async () => {
              if (publication && !publication.claim()) {
                await publication.finish();
                throw new Error("Type publication was cancelled");
              }
              let failure: string | undefined;
              try {
                return replaceOutputs();
              } catch (error) {
                failure = errorMessage(error);
                throw error;
              } finally {
                await publication?.finish(failure, keepRecovery);
              }
            }),
          );
        }
        function replacePair(
          first: readonly [stagedPath: string, livePath: string],
          second: readonly [stagedPath: string, livePath: string],
          backup?: string,
          parked = false,
        ) {
          let restore = parked;
          try {
            renameSync(...first);
            restore = true;
            renameSync(...second);
          } catch (error) {
            if (restore) {
              try {
                if (backup) renameSync(backup, first[1]);
                else rmSync(first[1], { force: true });
              } catch (cause) {
                if (!backup) throw cause;
                keepRecovery = true;
                throw new Error(
                  `Could not restore the types output. The original is at ${backup}`,
                  { cause },
                );
              }
            }
            throw error;
          }
        }
        function replaceOutputs(): LocalGeneratedZip {
          const zip = [staged.zipTypesPath, zipPath] as const;
          if (!apiPath) renameSync(...zip);
          else {
            const api = [staged.apiTypesPath, apiPath] as const;
            if (!apiBackup || tryBackupLink(apiPath, apiBackup)) replacePair(api, zip, apiBackup);
            else {
              // Keep the declaration in place until the ZIP is ready, even on volumes without links.
              const zipBackup =
                originalZip === null
                  ? undefined
                  : path.join(path.dirname(apiBackup), "previous-types.zip");
              const parkZip = zipBackup !== undefined && !tryBackupLink(zipPath, zipBackup);
              if (parkZip) renameSync(zipPath, zipBackup);
              replacePair(zip, api, zipBackup, parkZip);
            }
          }
          return { ...generated, zipPath };
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
