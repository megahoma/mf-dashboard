import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createConfirmationStore } from "../../src/entities/federated-types/index.ts";
import { verifyArchiveBytes } from "../../src/entities/federated-types/lib/archive.ts";
import { installRemoteTypes } from "../../src/features/refetch-types/index.ts";
import { rebuildAllTypes } from "../../src/features/rebuild-types/lib/all.ts";
import { runRebuildCommand } from "../../src/features/rebuild-types/lib/command.ts";
import { generateLocalFederatedTypes } from "../../src/features/rebuild-types/lib/generate.mts";
import { filesFingerprint, sha256 } from "../../src/shared/lib/fingerprint.ts";
import { createLogger } from "../../src/shared/lib/logging.ts";
import { localApp } from "../support/app.ts";

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const dependenciesPerApp = 80;

function prepareApp(root: string, name: string, port: number) {
  const folder = path.join(root, name);
  const exposes = { ".": "./src/index.ts" };
  const dts = { generateTypes: { compilerInstance: "tspc" } };
  const configFile = path.join(folder, "rsbuild.config.ts");
  write(
    configFile,
    `import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
export default { plugins: [pluginModuleFederation(${JSON.stringify({ name, dts, exposes })})] };`,
  );
  const compilerConfig = path.join(folder, "tsconfig.json");
  write(
    compilerConfig,
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
        plugins: [{ transform: "typescript-transform-paths", afterDeclarations: true }],
        types: [],
      },
      include: ["src"],
    }),
  );
  for (let i = 0; i < dependenciesPerApp; i++) {
    const previous = i ? `export * from "@/benchmark/dependency-${i - 1}";\n` : "";
    write(
      path.join(folder, `src/benchmark/dependency-${i}.ts`),
      `${previous}export type Example${i} = { readonly kind: ${i}; value: string };\n`,
    );
  }
  write(
    path.join(folder, exposes["."]),
    `export * from "@/benchmark/dependency-${dependenciesPerApp - 1}";\nexport default 0;`,
  );
  return localApp(name, folder, {
    configFile,
    port,
    tsconfig: compilerConfig,
    compilerInstance: "tspc",
  });
}

const compilerApiAb = process.argv.includes("--compiler-api-ab");
const args = process.argv.slice(2).filter((arg) => arg !== "--compiler-api-ab");
const [toolchain] = args;
assert.ok(
  toolchain && args.length === 1,
  "Usage: node --experimental-strip-types tests/performance/tspc-ab.mts <toolchain workspace> [--compiler-api-ab]",
);
if (compilerApiAb) {
  execFileSync(
    process.execPath,
    [
      "--experimental-strip-types",
      fileURLToPath(new URL("./tspc-graph.test.mts", import.meta.url)),
      toolchain,
    ],
    { stdio: "inherit" },
  );
}
const output = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tspc-ab-"));
const root = path.join(output, "fixture");
fs.mkdirSync(root);
console.log(`Output: ${output}`);
fs.cpSync(
  fs.realpathSync(path.resolve(toolchain, "node_modules")),
  path.join(root, "node_modules"),
  {
    recursive: true,
    verbatimSymlinks: true,
  },
);
write(path.join(root, "package.json"), JSON.stringify({ name: "mf-tspc-ab", private: true }));
const apps = ["first", "second"].map((name, i) => prepareApp(root, name, 4100 + i));
const patchCache = path.join(output, "serial-patch-cache");
const npmCache = path.join(output, "serial-npm-cache");
process.env.TSP_CACHE_DIR = patchCache;
process.env.npm_config_cache = npmCache;
const npm = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const useBuildCache = false;
const experimentalTsPatchCache = true;
const warmSeed = path.join(output, "seeded-snapshots");
const cases = [
  { probe: "cli", cache: "cold", concurrency: 2 },
  { probe: "api", cache: "cold", concurrency: 2 },
  { probe: "cli", cache: "warm", concurrency: 2 },
  { probe: "api", cache: "warm", concurrency: 2 },
];
const schedule = compilerApiAb
  ? [{ probe: "cli", cache: "seed", concurrency: 2 }, ...cases, ...[...cases].reverse(), ...cases]
  : [1, 2, 2, 1, 1, 2].map((concurrency) => ({ probe: "cli", cache: "batch", concurrency }));

let reference: { zip: string | undefined; api: string | undefined }[] | undefined;
const runs: {
  probe: string;
  cache: string;
  concurrency: number;
  elapsedMs: number;
  peakAttempts: number;
  retries: number;
  snapshotHits: number;
  apiProbes: number;
  logFile: string;
}[] = [];
for (const [run, { concurrency, probe, cache }] of schedule.entries()) {
  for (const app of apps) {
    for (const dir of ["dist", "node_modules", app.typesFolder])
      fs.rmSync(path.join(app.folder, dir), { recursive: true, force: true });
  }
  fs.rmSync(patchCache, { recursive: true, force: true });
  fs.rmSync(npmCache, { recursive: true, force: true });
  process.env.MF_DASHBOARD_EXPERIMENTAL_TSPC_API = probe === "api" ? "true" : "false";
  const lines: string[] = [];
  const log = createLogger({ enabled: () => true, write: (_level, line) => lines.push(line) });
  let seeded = false;
  const io = compilerApiAb
    ? {
        runRebuildCommand,
        installRemoteTypes,
        async generateLocalFederatedTypes(...args: Parameters<typeof generateLocalFederatedTypes>) {
          const cacheRoot = args[0].tsPatchCacheRoot;
          if (cacheRoot && cache === "warm" && !seeded) {
            fs.cpSync(warmSeed, cacheRoot, { recursive: true });
            seeded = true;
          }
          const result = await generateLocalFederatedTypes(...args);
          if (cacheRoot && cache === "seed") {
            for (const name of fs
              .readdirSync(cacheRoot)
              .filter((name) => /^[a-f0-9]{64}$/.test(name))) {
              const seed = path.join(warmSeed, name);
              if (!fs.existsSync(seed))
                fs.cpSync(path.join(cacheRoot, name), seed, { recursive: true });
            }
          }
          return result;
        },
      }
    : undefined;
  const start = performance.now();
  const report = await rebuildAllTypes(
    {
      apps,
      confirmations: createConfirmationStore(),
      envMode: "development",
      rebuildCommand: "",
      refetchCommand: "",
      zipPathOverride: () => undefined,
      useBuildCache,
      buildConcurrency: concurrency,
      experimentalTsPatchCache: cache !== "cold" && experimentalTsPatchCache,
      log,
      persist() {},
    },
    io,
  );
  const elapsedMs = Math.round(performance.now() - start);
  const logFile = compilerApiAb
    ? `run-${run + 1}-${probe}-${cache}.log`
    : `run-${run + 1}-c${concurrency}.log`;
  write(path.join(output, logFile), `${lines.join("\n")}\n`);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.rebuilt.sort(), apps.map(({ name }) => name).sort());
  const fingerprints = await Promise.all(
    apps.map(async ({ folder }) => {
      const output = path.join(folder, "dist/@mf-types");
      const zip = await verifyArchiveBytes(
        fs.readFileSync(`${output}.zip`),
        folder,
        async (_dir, files) => filesFingerprint(files),
      );
      const api = fs.existsSync(`${output}.d.ts`)
        ? sha256(fs.readFileSync(`${output}.d.ts`))
        : undefined;
      return { zip, api };
    }),
  );
  assert.ok(fingerprints.every(({ zip }) => zip));
  reference ??= fingerprints;
  assert.deepEqual(fingerprints, reference, "Declarations must match across runs");
  const retries = lines.filter((line) => line.startsWith("types.rebuild.all.exclusive ")).length;
  assert.equal(retries, 0, "A retry would invalidate this comparison");
  let active = 0;
  let peakAttempts = 0;
  for (const line of lines) {
    if (line.startsWith("types.rebuild.all.generation.started "))
      peakAttempts = Math.max(peakAttempts, ++active);
    if (line.startsWith("types.rebuild.all.generation.finished ")) active--;
  }
  assert.equal(peakAttempts, concurrency, "Generation attempts must overlap in the parallel run");
  const snapshotHits = lines.filter((line) =>
    /^types\.rebuild\.tspc-cache .*\baction=hit\b/.test(line),
  ).length;
  const apiProbes = lines.filter((line) =>
    /step=tspc-files-api .*succeeded=true$/.test(line),
  ).length;
  if (cache === "seed") {
    assert.ok(fs.readdirSync(warmSeed).length, "The CLI warmup must produce a reusable snapshot");
    continue;
  }
  if (compilerApiAb) {
    const parallelApps = lines.filter((line) =>
      /^types\.rebuild\.all\.generation\.finished .*mode=parallel .*succeeded=true/.test(line),
    ).length;
    assert.equal(apiProbes, probe === "api" ? parallelApps : 0, "Verify which probe actually ran");
    assert.equal(snapshotHits, cache === "warm" ? parallelApps : 0, "Verify the cache state");
  }
  const measurement = {
    probe,
    cache,
    concurrency,
    elapsedMs,
    peakAttempts,
    retries,
    snapshotHits,
    apiProbes,
    logFile,
  };
  runs.push(measurement);
  console.log(JSON.stringify(measurement));
}
const median = (concurrency: number) =>
  runs
    .filter((run) => run.concurrency === concurrency)
    .map(({ elapsedMs }) => elapsedMs)
    .sort((a, b) => a - b)[1];
const serialMs = median(1);
const parallelMs = median(2);
const comparisons = ["cold", "warm"].map((cache) => {
  const elapsed = (probe: string) =>
    runs
      .filter((run) => run.cache === cache && run.probe === probe)
      .map((run) => run.elapsedMs)
      .sort((a, b) => a - b)[1];
  const cliMs = elapsed("cli");
  const apiMs = elapsed("api");
  return { cache, cliMs, apiMs, differencePct: Math.round(1000 * (apiMs / cliMs - 1)) / 10 };
});
const summary = {
  apps: apps.length,
  dependenciesPerApp,
  node: process.version,
  npm,
  sources: "synthetic",
  useBuildCache,
  experimentalTsPatchCache: compilerApiAb ? undefined : experimentalTsPatchCache,
  verifiedDeclarationFingerprints: true,
  standaloneApiDeclarationsCompared: reference?.filter(({ api }) => api !== undefined).length,
  ...(compilerApiAb
    ? { comparisons }
    : {
        serialMs,
        parallelMs,
        differencePct: Math.round(1000 * (parallelMs / serialMs - 1)) / 10,
      }),
  runs,
};
write(path.join(output, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary));
