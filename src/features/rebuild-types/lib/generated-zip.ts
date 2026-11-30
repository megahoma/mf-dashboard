import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
import { fingerprintArchiveAsync } from "../../../entities/federated-types/lib/evidence-worker-client.mts";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { errorMessage } from "../../../shared/lib/errors.ts";
import { hasZipPrefix } from "../../../shared/lib/zip.ts";
import type { LocalGeneratedZip, PreparedGeneratedZip } from "../models/generate.ts";
import type { CompilerRemoteOptions } from "../models/compiler-inputs.ts";

function fileRevision({ ino, size, mtimeNs, ctimeNs }: BigIntStats): string {
  return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

export function zipRevision(zipPath: string): string | null {
  const stat = statSync(zipPath, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`types ZIP path is not a file: ${zipPath}`);
  return fileRevision(stat);
}

export function apiTypesRevision(file: string): string | null | undefined {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isFile()) return fileRevision(stat);
  } catch {
    // Without a known revision a direct build cannot prove it wrote the declaration.
  }
}

export async function readApiTypesHash(file: string, before?: string | null) {
  const revision = apiTypesRevision(file);
  if (!revision || revision === before) return;
  const bytes = await readFile(file).catch(() => undefined);
  if (bytes && apiTypesRevision(file) === revision) return sha256(bytes);
}

export async function readTypesZip(
  zipPath: string,
  verifyIn?: string,
): Promise<LocalGeneratedZip | null> {
  if (zipRevision(zipPath) == null) return null;
  const bytes = await readFile(zipPath);
  if (!hasZipPrefix(bytes)) return null;
  if (verifyIn) await fingerprintArchiveAsync(bytes, verifyIn);
  return { zipPath, zipHash: sha256(bytes) };
}

export async function generatedZip(
  zipPath: string,
  before: string | null,
  appDir: string,
): Promise<LocalGeneratedZip> {
  if (before !== null && before === zipRevision(zipPath))
    throw new Error(`generation did not write the types ZIP: ${zipPath}`);
  const zip = await readTypesZip(zipPath, appDir);
  if (!zip) throw new Error(`generated types ZIP is missing or invalid: ${zipPath}`);
  return zip;
}

export function stageTypesOutput(
  remote: CompilerRemoteOptions,
  zipPath: string,
  appDir: string,
  readAssets: (options: CompilerRemoteOptions) => { zipTypesPath: string; apiTypesPath: string },
  verifyBuildConfig: () => void,
  registry?: string,
) {
  const parent = path.dirname(zipPath);
  const typesFolder = path.basename(zipPath, ".zip");
  if (remote.typesFolder && remote.typesFolder !== typesFolder) return;
  const apiPath = remote.generateAPITypes ? path.join(parent, `${typesFolder}.d.ts`) : undefined;
  const original = readAssets(remote);
  if (original.zipTypesPath !== zipPath || (apiPath && original.apiTypesPath !== apiPath)) return;
  for (const file of apiPath ? [zipPath, apiPath] : [zipPath]) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink > 1)) return;
  }
  const originalZip = zipRevision(zipPath);
  const originalApi = apiPath ? zipRevision(apiPath) : null;
  mkdirSync(parent, { recursive: true });
  const directory = registry
    ? path.join(parent, `.mf-stage-${path.basename(registry)}`)
    : mkdtempSync(path.join(parent, ".mf-stage-"));
  if (registry) {
    // Record ownership before mkdir so a killed generator cannot leave an untracked directory.
    writeFileSync(path.join(registry, "output"), directory, { flag: "wx" });
    mkdirSync(directory, { mode: 0o700 });
  }
  const dispose = () => rmSync(directory, { recursive: true, force: true });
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
      abortOnError: true,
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
      repairReplay(error: unknown, configDirectory: string): unknown {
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
          if (!stat.isFile() || stat.nlink !== 1)
            throw new Error("Unexpected compiler project file");
          const config = JSON.parse(readFileSync(file, "utf8"));
          if (config.extends !== tsConfigPath) throw new Error("Unexpected compiler project base");
          config.extends = originalConfig;
          // Replay diagnostics without putting new files in the removed staging tree.
          const outDir = `${file}.output`;
          Object.assign(config.compilerOptions, {
            outDir,
            declarationDir: outDir,
            tsBuildInfoFile: `${file}.tsbuildinfo`,
          });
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
      },
      async preparePublication(): Promise<PreparedGeneratedZip> {
        const { zipHash } = await generatedZip(staged.zipTypesPath, null, appDir);
        const apiHash = apiPath ? await readApiTypesHash(staged.apiTypesPath) : undefined;
        if (apiPath && !apiHash)
          throw new Error(`generated API declaration is missing or unreadable: ${apiPath}`);
        return { zipPath, zipHash, apiHash, publish };
        function publish(): LocalGeneratedZip {
          // The compiler and parent checks can run while the build configuration changes.
          verifyBuildConfig();
          if (
            zipRevision(zipPath) !== originalZip ||
            (apiPath && zipRevision(apiPath) !== originalApi)
          )
            throw new Error("Types output changed during generation");
          const apiBackup = path.join(work, "previous-api.d.ts");
          if (apiPath) {
            if (originalApi !== null) copyFileSync(apiPath, apiBackup);
            renameSync(staged.apiTypesPath, apiPath);
          }
          try {
            renameSync(staged.zipTypesPath, zipPath);
          } catch (error) {
            if (apiPath) {
              if (originalApi === null) rmSync(apiPath, { force: true });
              else renameSync(apiBackup, apiPath);
            }
            throw error;
          }
          return { zipPath, zipHash };
        }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
