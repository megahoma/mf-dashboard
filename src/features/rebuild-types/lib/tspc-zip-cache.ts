import { lstatSync } from "node:fs";
import path from "node:path";
import { resolveTypesPath } from "../../../entities/federated-types/lib/destination.ts";
import { assertTreeInside } from "../../../entities/federated-types/lib/types-tree.ts";
import { checkedTreeFingerprint } from "../../../entities/federated-types/lib/tree-fingerprint.ts";
import { noLog } from "../../../shared/config/logging.ts";
import { sha256 } from "../../../shared/lib/fingerprint.ts";
import { pathIsInside } from "../../../shared/lib/paths.ts";
import { fileRevision, hasZipPrefix, readZipSnapshot } from "../../../shared/lib/zip.ts";
import type { CompilerOutput } from "../models/compiler-inputs.ts";
import type {
  LocalGenerationInput,
  LocalGenerationResult,
  MeasureGenerationPhase,
  PreparedGeneratedZip,
} from "../models/generate.ts";
import { TSPC_ZIP_EMIT_EXIT } from "../models/tspc-zip-emit.ts";

export const verifyTspcDeclarations = `
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const [library, config, buildInfo, targets, graph] = process.argv.slice(1);
const exits = ${JSON.stringify(TSPC_ZIP_EMIT_EXIT)};
let stage = "read-proof";
let declarations = 0;
let currentFile;
function reject(reason, diagnostic, ioCode) {
  const file = diagnostic?.file?.fileName ?? currentFile;
  const fileId = file && require("node:crypto").createHash("sha256")
    .update(path.relative(process.cwd(), file)).digest("hex").slice(0, 12);
  const detail = { reason, checkedFiles: declarations, diagnosticCode: diagnostic?.code, fileId, ioCode };
  fs.writeSync(1, "\\nzip-emit " + JSON.stringify(detail) + "\\n");
  process.exit(exits[reason]);
}
try {
  const dirs = JSON.parse(targets);
  const expected = JSON.parse(fs.readFileSync(graph, "utf8"));
  stage = "load-compiler";
  const ts = require(library);
  if (ts.version !== "5.9.3") reject("typescript-version");
  function rejectWrite() { reject("unexpected-write"); }
  for (const method of ["writeFile", "createDirectory", "deleteFile", "setModifiedTime"])
    if (typeof ts.sys[method] === "function") ts.sys[method] = rejectWrite;
  stage = "invalid-config";
  const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (item) => reject(stage, item),
  });
  if (!parsed || parsed.errors.length) reject(stage, parsed?.errors[0]);
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify({ ...parsed.options, configFilePath: undefined })),
                         expected.options)) reject("options-mismatch");
  stage = "create-program";
  const options = { ...parsed.options };
  if (options.incremental || options.composite) options.tsBuildInfoFile = buildInfo;
  const host = ts.createCompilerHost(options);
  // Match tspc 3.3.0 with TS 5.9.3. The ZIP gate rejects plugin metadata
  // that could opt the CLI into ParseAll and change transformer directives.
  host.jsDocParsingMode = ts.JSDocParsingMode.ParseForTypeErrors;
  host.writeFile = rejectWrite;
  const program = ts.createProgram({
    rootNames: parsed.fileNames, options, host, projectReferences: parsed.projectReferences,
    configFileParsingDiagnostics: parsed.errors,
  });
  const sources = program.getSourceFiles();
  const files = sources.map((source) => source.fileName).sort();
  if (!isDeepStrictEqual(files, expected.files)) reject("graph-mismatch");
  const isError = (item) => item.category === ts.DiagnosticCategory.Error;
  stage = "pre-emit-diagnostic";
  const diagnostic = ts.getPreEmitDiagnostics(program).find(isError);
  if (diagnostic) reject(stage, diagnostic);
  stage = "emit-failed";
  // TS 5.9.3 sets emitSkipped for JSON in a declaration-only emit. Use the
  // compiler's own output plan: a JSON import alone cannot explain a missing file.
  const pending = new Set();
  let skipsJson = false;
  if (options.emitDeclarationOnly && !options.noEmit && !options.outFile &&
      sources.some(ts.isJsonSourceFile)) {
    const expect = (file) => {
      const target = path.resolve(file);
      if (pending.has(target)) reject("unexpected-output");
      pending.add(target);
    };
    ts.forEachEmittedFile(program, (output, source) => {
      if (!source) {
        if (path.resolve(output.buildInfoPath) !== buildInfo) reject("unexpected-output");
        expect(buildInfo);
      } else if (ts.isJsonSourceFile(source)) {
        if (output.declarationFilePath || output.declarationMapPath) reject("unexpected-output");
        skipsJson = true;
      } else {
        if (!output.declarationFilePath) reject("emit-skipped");
        expect(output.declarationFilePath);
        if (output.declarationMapPath) expect(output.declarationMapPath);
      }
    }, undefined, false, false, true); // Include the private build info in the plan.
  }
  const emitted = program.emit(undefined, (file, text, bom) => {
    file = path.resolve(file);
    if (skipsJson && !pending.delete(file)) reject("unexpected-output");
    if (file === buildInfo) return;
    currentFile = file;
    if (!/\\.d\\.[cm]?ts(?:\\.map)?$/i.test(file)) reject("unexpected-output");
    if (!dirs.some((dir) => {
      const relative = path.relative(dir, file);
      return relative && relative !== ".." && !relative.startsWith(".." + path.sep) &&
        !path.isAbsolute(relative);
    })) reject("output-outside-tree");
    stage = "declaration-stat";
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) reject("declaration-not-file");
    if (stat.nlink !== 1) reject("declaration-hardlink");
    stage = "declaration-realpath";
    if (fs.realpathSync.native(file) !== file) reject("declaration-path-mismatch");
    stage = "declaration-read";
    if (!fs.readFileSync(file).equals(Buffer.from((bom ? "\\uFEFF" : "") + text)))
      reject("declaration-content-mismatch");
    declarations++;
    currentFile = undefined;
    stage = "emit-failed";
  });
  const emitError = emitted.diagnostics.find(isError);
  if (emitError) reject("emit-diagnostic", emitError);
  if (emitted.emitSkipped && !skipsJson) reject("emit-skipped");
  if (skipsJson && pending.size) {
    currentFile = pending.values().next().value;
    reject("incomplete-emit");
  }
  if (!declarations) reject("empty-emit");
} catch (error) {
  reject(stage, undefined, error?.code);
}
process.stdout.write("verified declarations\\n");
`;

export async function tspcOutputFingerprint(
  appDir: string,
  declarationTrees: readonly string[],
  apiPath?: string,
): Promise<string> {
  const roots = [...new Set(declarationTrees.map((root) => path.resolve(root)))].sort();
  const fingerprints: string[] = [];
  for (const root of roots) {
    if (roots.some((parent) => parent !== root && pathIsInside(parent, root))) continue;
    if (resolveTypesPath(appDir, root) !== root) throw new Error("Linked declaration tree");
    assertTreeInside(root, { rejectHardLinks: true });
    fingerprints.push(await checkedTreeFingerprint(root, noLog));
  }
  if (apiPath) fingerprints.push(sha256((await stableFile(appDir, apiPath)).bytes));
  return sha256(JSON.stringify(fingerprints));
}

async function stableFile(appDir: string, file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || resolveTypesPath(appDir, file) !== file)
    throw new Error("Unverified generated type file");
  const snapshot = await readZipSnapshot(file);
  if (
    snapshot.revision !== fileRevision(stat) ||
    snapshot.revision !== fileRevision(lstatSync(file, { bigint: true })) ||
    resolveTypesPath(appDir, file) !== file
  )
    throw new Error("Generated type file changed during verification");
  return snapshot;
}

export async function reuseTspcZip(
  input: LocalGenerationInput,
  zipPath: string,
  proof: NonNullable<CompilerOutput["tspcZipCheck"]>,
  generate: () => Promise<PreparedGeneratedZip>,
  recheck: () => Promise<CompilerOutput["tspcZipCheck"]>,
  measure: MeasureGenerationPhase,
  verifyBuildConfig: () => void,
): Promise<LocalGenerationResult> {
  const readInputs = (check: typeof proof) =>
    measure("inputsMs", () =>
      measure("inputHashMs", () => check.inputs(input.workspaceFingerprint), "tspc-zip-inputs"),
    );
  const readOutputs = (check: typeof proof) =>
    measure("inputsMs", () => measure("inputHashMs", check.outputs, "tspc-zip-outputs"));
  const key = (inputs: string, outputs: string) => `tspc-v2:${inputs}:${outputs}`;
  const confirmed = input.cacheBypass ? undefined : input.confirmed;
  const saved =
    confirmed && /^tspc-v2:([0-9a-f]{64}):([0-9a-f]{64})$/.exec(confirmed.inputsFingerprint);
  let cacheReason: LocalGenerationResult["cacheReason"] = input.cacheBypass ?? "no-confirmation";
  let cacheDetail: LocalGenerationResult["cacheDetail"];
  const checkConfirmedZip = async (
    fingerprint: string,
  ): Promise<LocalGenerationResult | undefined> => {
    if (!confirmed || !saved) return;
    cacheReason = "zip-path-changed";
    if (confirmed.zipPath !== zipPath) return;
    cacheReason = "zip-missing-or-invalid";
    const { bytes, revision } = await measure("zipMs", () => stableFile(input.appDir, zipPath));
    cacheReason = "zip-changed";
    const zipHash = sha256(bytes);
    if (!hasZipPrefix(bytes) || zipHash !== confirmed.zipHash) return;
    cacheReason = "inputs-changed";
    if (fingerprint !== saved[1]) return;
    cacheReason = "retained-types-changed";
    const outputs = await readOutputs(proof);
    if (outputs !== saved[2]) return;

    cacheReason = "compiler-unverified";
    cacheDetail = "tspc-zip-check-emit";
    await measure("inputsMs", () =>
      measure("inputCompilerMs", proof.verifyDeclarations, "tspc-zip-check-emit"),
    );
    cacheDetail = "tspc-zip-inputs";
    const currentInputs = await readInputs(proof);
    cacheDetail = undefined;
    cacheReason = "inputs-changed";
    if (currentInputs !== fingerprint) return;
    cacheReason = "retained-types-changed";
    if ((await readOutputs(proof)) !== outputs) return;
    cacheReason = "zip-changed";
    if (
      fileRevision(lstatSync(zipPath, { bigint: true })) !== revision ||
      resolveTypesPath(input.appDir, zipPath) !== zipPath
    )
      return;
    verifyBuildConfig();
    return {
      zipPath,
      zipHash,
      inputsFingerprint: confirmed.inputsFingerprint,
      current: true,
      cacheReason: "cache-hit",
    };
  };

  let fingerprint: string | undefined;
  try {
    fingerprint = await readInputs(proof);
  } catch {
    if (input.cacheBypass !== "forced-rebuild") {
      cacheReason = "compiler-unverified";
      cacheDetail = "tspc-zip-inputs";
    }
  }
  if (fingerprint) {
    const cached = await checkConfirmedZip(fingerprint).catch(() => undefined);
    if (cached) return cached;
  }
  // Hashing inputs can yield while the graph or output paths change, even on a cold build.
  const emitProof = await recheck();
  const zip = await generate();
  let inputsFingerprint: string | null = null;
  if (fingerprint && emitProof) {
    let refreshedInputs: string | undefined;
    try {
      refreshedInputs = await readInputs(emitProof);
    } catch {
      // Keep an explicit rebuild or a more specific reason for rejecting the old ZIP.
      if (cacheReason === "no-confirmation") {
        cacheReason = "compiler-unverified";
        cacheDetail = "tspc-zip-inputs";
      }
    }
    if (refreshedInputs === fingerprint) {
      try {
        const outputs = await readOutputs(emitProof);
        verifyBuildConfig();
        inputsFingerprint = key(fingerprint, outputs);
      } catch {
        // The generated ZIP still follows the existing validation and publication rules.
      }
    }
  }
  return {
    ...zip,
    inputsFingerprint,
    current: false,
    cacheReason,
    ...(cacheDetail && { cacheDetail }),
  };
}
