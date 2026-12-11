import { TSPC_API_PROBE_EXIT } from "../models/compiler-inputs.ts";

// Executed by the same Node runtime as tspc. The probe never loads ts-patch or transformers.
export const compilerProgramProbe = `
const { isAbsolute } = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const exit = ${JSON.stringify(TSPC_API_PROBE_EXIT)};
const [library, file, expectedOptions] = process.argv.slice(1);
const ts = require(library);
if (ts.version !== "5.9.3") process.exit(exit["cli-fallback-probe-typescript-version"]);

function rejectWrite() {
  throw new Error("Compiler probe attempted a write");
}
const sys = {
  ...ts.sys,
  writeFile: rejectWrite,
  createDirectory: rejectWrite,
  onUnRecoverableConfigFileDiagnostic: () => process.exit(exit["cli-fallback-probe-config-invalid"]),
};
const config = ts.getParsedCommandLineOfConfigFile(file, undefined, sys);
if (!config || config.errors.length) process.exit(exit["cli-fallback-probe-config-invalid"]);
if (!isDeepStrictEqual(JSON.parse(JSON.stringify(config.options)), JSON.parse(expectedOptions)))
  process.exit(exit["cli-fallback-probe-config-changed"]);
const options = { ...config.options, listFilesOnly: true, generateTrace: undefined, pretty: false };
if (options.watch || options.traceResolution) process.exit(exit["cli-fallback-probe-unsupported-options"]);

const host = ts.createIncrementalCompilerHost(options, sys);
host.jsDocParsingMode = ts.JSDocParsingMode.ParseForTypeErrors;
const program = ts.createProgram({
  rootNames: config.fileNames,
  options,
  host,
  projectReferences: config.projectReferences,
  configFileParsingDiagnostics: config.errors,
});
if (
  program.getConfigFileParsingDiagnostics().length ||
  program.getSyntacticDiagnostics().length ||
  program.getOptionsDiagnostics().length
) process.exit(exit["cli-fallback-probe-compiler-diagnostics"]);
const files = program.getSourceFiles().map((source) => source.fileName);
if (!files.length || files.some((file) => !isAbsolute(file) || /[\\r\\n]/.test(file)))
  process.exit(exit["cli-fallback-unverified-file-list"]);
process.stdout.write(files.join("\\n") + "\\n");
`;
