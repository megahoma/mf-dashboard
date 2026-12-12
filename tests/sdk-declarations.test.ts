import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyArchiveBytes } from "../src/entities/federated-types/lib/archive.ts";
import { checkSdkDeclarations } from "../src/entities/federated-types/lib/sdk-declarations.ts";
import { MAX_ARCHIVE_INDEX_EXPANDED_BYTES } from "../src/entities/federated-types/models/install.ts";
import { sdkDeclarationProject } from "../src/features/rebuild-types/lib/sdk-project.ts";
import { DiagnosticError } from "../src/shared/models/diagnostic-error.ts";

function check(files: Record<string, string>, entries = ["index.d.ts"]) {
  const declarations = new Map(
    Object.entries(files).map(([name, text]) => [name, Buffer.from(text)]),
  );
  checkSdkDeclarations("unused", declarations, { entries: entries.map((name) => ({ name })) });
}

test("SDK declarations follow reachable relative types once, including cycles and directory imports", () => {
  const files = {
    "ui/card.d.ts": "export * from './../out/card';",
    "out/card.d.ts": `
      import type { Model } from "./model.js";
      export type { Label } from "./labels/";
      export type { External } from "other-package";
      export type Data = import("./data.mjs").Data;
      export interface Card { model: Model; }
    `,
    "out/model.d.ts": "export * from './card'; export interface Model {}",
    "out/labels/index.d.ts": "export type Label = string;",
    "out/data.d.mts": "import Values = require('./values.cjs'); export type Data = Values.Value;",
    "out/values.d.cts": "export type Value = string;",
    "unrelated.d.ts": "export * from './missing';",
  };
  check(files, ["./ui/card.d.ts"]);
  for (const name of [
    "out/model.d.ts",
    "out/labels/index.d.ts",
    "out/data.d.mts",
    "out/values.d.cts",
  ]) {
    const incomplete: Record<string, string> = { ...files };
    delete incomplete[name];
    assert.throws(() => check(incomplete, ["ui/card.d.ts"]), /missing declaration/);
  }
});

test("SDK declarations distinguish ambient assets from missing modules and follow present asset types", () => {
  const files = {
    "index.d.ts": "export * from './out/card';",
    "out/card.d.ts": `
      import styles from './styles.module.css';
      import './theme.css';
      // export * from './fake';
      export type Name = keyof typeof styles | "import('./fake')";
      export type Other = import("@scope/other").Other;
    `,
  };
  check(files);
  assert.throws(
    () => check({ ...files, "out/theme.css.d.ts": "export * from './palette';" }),
    /missing declaration out\/palette\.d\.ts/,
  );
  assert.throws(
    () => check({ "index.d.ts": "export * from './guide.mdx';" }),
    /missing declaration/,
  );
  check({ "index.d.ts": "export * from './demo.js';", "demo.js.d.ts": "export {};" });
});

test("asset queries and fragments are exempt only after checking the full typed path", () => {
  for (const asset of [
    "icon.svg?url",
    "icon.svg#sprite",
    "font.woff2",
    "view.vue",
    "view.svelte",
    "page.html?raw",
    "image.avif",
    "notes.txt?raw",
    "asset.wasm?url",
    "video.mp4?url",
    "worker.ts?worker",
    "service.ts?sharedworker&inline",
  ]) {
    const declarations = new Map([
      ["index.d.ts", Buffer.from("export * from './out/index';")],
      ["out/index.d.ts", Buffer.from(`export { default } from './${asset}';`)],
    ]);
    const validate = (sources: string[]) =>
      checkSdkDeclarations("unused", declarations, {
        entries: [{ name: "index.d.ts" }],
        compiledTypesFolder: "out",
        project: { rootDir: path.resolve("src"), sources },
      });
    validate(["index.ts"]);
    assert.throws(() => validate(["index.ts", asset + ".ts"]), /missing declaration/);
    declarations.set("out/" + asset + ".d.ts", Buffer.from("export * from './required';"));
    assert.throws(() => validate(["index.ts"]), /missing declaration out\/required/);
  }
  assert.throws(
    () =>
      check({
        "index.d.ts": "export * from './view';",
        "view.d.ts": "export * from './model?alias=icon.svg';",
      }),
    /missing declaration/,
  );
});

test("the observed SDK project disambiguates assets, suffixes and stale ZIP alternatives", (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-project-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      compilerOptions: { rootDir: path.join(root, "src"), moduleSuffixes: [".native", ""] },
      files: [
        "index.ts",
        "model.native.ts",
        "model.ts",
        "guide.mdx.ts",
        "tokens.css.ts",
        "labels/index.native.mts",
        "ambient.d.ts",
        "../other.ts",
      ].map((name) => path.join(root, "src", name)),
    }),
  );
  const project = sdkDeclarationProject(file);
  assert.ok(project);
  assert.deepEqual(project.sources, [
    "index.ts",
    "model.native.ts",
    "model.ts",
    "guide.mdx.ts",
    "tokens.css.ts",
    "labels/index.native.mts",
  ]);
  const declarations = new Map([
    ["index.d.ts", Buffer.from("export * from './out/index';")],
    [
      "out/index.d.ts",
      Buffer.from(`
        export * from './model.js';
        export * from './guide.mdx';
        export * from './tokens.css';
        export * from './labels/index.mjs';
        import './ambient.css';
      `),
    ],
    ["out/model.d.ts", Buffer.from("export * from './unused';")],
    ["out/guide.mdx/index.d.ts", Buffer.from("export {};")],
  ]);
  const validate = () =>
    checkSdkDeclarations("unused", declarations, {
      entries: [{ name: "index.d.ts" }],
      compiledTypesFolder: "out",
      project,
    });
  const required = [
    "model.native.d.ts",
    "guide.mdx.d.ts",
    "tokens.css.d.ts",
    "labels/index.native.d.mts",
  ];
  for (const name of required) declarations.set("out/" + name, Buffer.from("export {};"));
  validate();
  for (const name of required) {
    declarations.delete("out/" + name);
    assert.throws(
      validate,
      (error) =>
        error instanceof Error && error.message.includes("missing declaration out/" + name),
    );
    declarations.set("out/" + name, Buffer.from("export {};"));
  }
  // The SDK can leave a stale .native declaration after the source has been removed.
  assert.throws(
    () =>
      checkSdkDeclarations("unused", declarations, {
        entries: [{ name: "index.d.ts" }],
        compiledTypesFolder: "out",
        project: { ...project, sources: ["index.ts", "model.ts"] },
      }),
    /model\.native\.d\.ts shadows out\/model\.d\.ts/,
  );
});

test("SDK projects use fresh inherited suffixes and keep known sources if the base cannot be read", (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-suffixes-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, "tsconfig.json");
  const parent = path.join(root, "base.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      extends: "./base.json",
      compilerOptions: { rootDir: "." },
      files: ["model.mdx.ts"],
    }),
  );
  assert.deepEqual(sdkDeclarationProject(file)?.sources, ["model.mdx.ts"]);
  for (const suffix of [".native", ".web"]) {
    const text = JSON.stringify({ compilerOptions: { moduleSuffixes: [suffix, ""] } });
    const bytes = Buffer.from("\uFEFF" + text, "utf16le");
    fs.writeFileSync(parent, suffix === ".web" ? bytes.swap16() : bytes);
    assert.deepEqual(sdkDeclarationProject(file)?.moduleSuffixes, [suffix, ""]);
  }
});

test("SDK source precedence is independent from declaration suffix precedence", () => {
  for (const [first, second] of [
    ["ts", "tsx"],
    ["tsx", "js"],
    ["js", "jsx"],
  ]) {
    const declarations = new Map([
      ["index.d.ts", Buffer.from("export * from './model';")],
      ["model.d.ts", Buffer.from("export {};")],
    ]);
    const validate = () =>
      checkSdkDeclarations("unused", declarations, {
        entries: [{ name: "index.d.ts" }],
        project: {
          rootDir: path.resolve("src"),
          sources: ["model.native." + second, "model." + first],
          moduleSuffixes: [".native", ""],
          allowJs: true,
        },
      });
    validate();
    declarations.set("model.native.d.ts", Buffer.from("export {};"));
    assert.throws(validate, /model\.native\.d\.ts shadows model\.d\.ts/);
  }
});

test("JSX extension substitution reverses both TS and JS pairs only on the first basename", () => {
  for (const language of ["ts", "js"]) {
    const validate = (request: string, base: string, expected: string) => {
      const declarations = new Map([
        ["index.d.ts", Buffer.from(`export * from './${request}';`)],
        [expected + ".d.ts", Buffer.from("export {};")],
      ]);
      checkSdkDeclarations("unused", declarations, {
        entries: [{ name: "index.d.ts" }],
        project: {
          rootDir: path.resolve("src"),
          sources: [base + "." + language, base + ".native." + language + "x"],
          moduleSuffixes: [".native", ""],
          allowJs: true,
        },
      });
    };
    validate("model.jsx", "model", "model.native");
    validate("model.tsx", "model", "model.native");
    validate("model.js", "model", "model");
    validate("model.jsx", "model.jsx", "model.jsx");
    validate("model.jsx", "model.jsx/index", "model.jsx/index");
  }
});

test("only Node10 searches all TypeScript basenames before JavaScript", () => {
  const validate = (node10Resolution: boolean, output: string) =>
    checkSdkDeclarations(
      "unused",
      new Map([
        ["index.d.ts", Buffer.from("export * from './model.mdx';")],
        [output, Buffer.from("export {};")],
      ]),
      {
        entries: [{ name: "index.d.ts" }],
        project: {
          rootDir: path.resolve("src"),
          sources: ["model.mdx.native.js", "model.mdx/index.ts"],
          moduleSuffixes: [".native", ""],
          allowJs: true,
          node10Resolution,
        },
      },
    );
  const js = "model.mdx.native.d.ts";
  const ts = "model.mdx/index.d.ts";
  validate(true, ts);
  validate(false, js);
  assert.throws(() => validate(true, js), /missing declaration model\.mdx\/index/);
  assert.throws(() => validate(false, ts), /missing declaration model\.mdx\.native/);
});

test("SDK Node10 resolution follows inherited options, CLI overrides and response file order", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-node10-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const project = path.join(app, "sdk.json");
  fs.writeFileSync(
    project,
    JSON.stringify({
      extends: "./base.json",
      compilerOptions: { rootDir: ".", module: "ESNext" },
      files: [],
    }),
  );
  fs.writeFileSync(
    path.join(app, "base.json"),
    JSON.stringify({
      compilerOptions: { moduleResolution: "Node" },
    }),
  );
  fs.writeFileSync(path.join(app, "build.args"), "--moduleResolution node10");
  const read = (...args: string[]) => sdkDeclarationProject(project, args, app)?.node10Resolution;
  assert.equal(read(), true);
  assert.equal(read("--moduleResolution", "Bundler"), false);
  assert.equal(read("--moduleResolution", "node16", "@build.args"), true);
  assert.equal(read("@build.args", "--moduleResolution", "nodeNext"), false);
  assert.equal(read("--moduleResolution", "null", "-m", "commonjs"), true);
  assert.equal(read("--moduleResolution", "null", "-m", "preserve"), false);
});

test("SDK exposes require the matching module format even if the old wrapper still resolves", () => {
  const rootDir = path.resolve("src");
  for (const ext of ["mts", "cts", "mjs", "cjs"]) {
    const kind = ext[0];
    const input = "next." + ext;
    const declarations = new Map([
      ["index.d.ts", Buffer.from("export * from './out/old';")],
      ["out/old.d.ts", Buffer.from("export {};")],
      ["out/next.d." + kind + "ts", Buffer.from("export {};")],
    ]);
    const validate = () =>
      checkSdkDeclarations("unused", declarations, {
        entries: [{ name: "index.d.ts", source: path.join(rootDir, input) }],
        compiledTypesFolder: "out",
        project: { rootDir, sources: ["old.ts", input], allowJs: true },
      });
    assert.throws(validate, /stale declaration index\.d\.ts/);
    declarations.set("index.d.ts", Buffer.from(`export * from './out/next.${kind}js';`));
    validate();
  }
});

test("SDK public aliases must point to the current source, even with both targets in the ZIP", () => {
  const rootDir = path.resolve("src");
  const declarations = new Map([
    ["ui/index.d.ts", Buffer.from("export * from '../out/old';")],
    ["out/old.d.ts", Buffer.from("export {};")],
    ["out/new.mdx.d.ts", Buffer.from("export default class Model { accessor x: 'yes'; }")],
  ]);
  const validate = () =>
    checkSdkDeclarations("unused", declarations, {
      entries: [{ name: "./ui/index.d.ts", source: path.join(rootDir, "new.mdx.ts") }],
      compiledTypesFolder: "out",
      project: { rootDir, sources: ["old.ts", "new.mdx.ts"] },
    });
  assert.throws(validate, /stale declaration ui\/index\.d\.ts/);
  declarations.set("ui/index.d.ts", Buffer.from("export {};"));
  assert.throws(validate, /missing export/);
  declarations.set("ui/index.d.ts", Buffer.from("export * from '../out/new.mdx';"));
  validate();
});

test("SDK CLI suffixes follow response file order, cwd and quoting without reading a build info argument", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-args-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const project = path.join(app, "config", "sdk.json");
  fs.mkdirSync(path.dirname(project));
  fs.writeFileSync(
    project,
    JSON.stringify({
      compilerOptions: { rootDir: "..", moduleSuffixes: [".base", ""] },
      files: ["../index.ts"],
    }),
  );
  fs.writeFileSync(path.join(app, "config", "build.args"), '--moduleSuffixes .web, "@other args"');
  fs.writeFileSync(
    path.join(app, "other args"),
    Buffer.from('\uFEFF--moduleSuffixes ".native,"', "utf16le"),
  );
  const state = path.join(app, "@cache.tsbuildinfo");
  fs.writeFileSync(state, "owned by compiler");
  fs.writeFileSync(path.join(app, "cache.tsbuildinfo"), "--moduleSuffixes .wrong,");
  const args = ["@config/build.args", "--tsBuildInfoFile", "@cache.tsbuildinfo"];
  const read = (...extra: string[]) => sdkDeclarationProject(project, [...args, ...extra], app);
  assert.deepEqual(read()?.moduleSuffixes, [".native", ""]);
  assert.deepEqual(read("--moduleSuffixes", ".last,")?.moduleSuffixes, [".last", ""]);
  assert.deepEqual(sdkDeclarationProject(project)?.moduleSuffixes, [".base", ""]);
  assert.equal(fs.readFileSync(state, "utf8"), "owned by compiler");
});

test("SDK checkJs implies allowJs unless an explicit allowJs takes precedence", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-js-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const project = path.join(app, "sdk.json");
  const base = path.join(app, "base.json");
  fs.writeFileSync(
    project,
    JSON.stringify({
      extends: "./base.json",
      compilerOptions: { rootDir: "." },
      files: ["index.ts"],
    }),
  );
  fs.writeFileSync(
    path.join(app, "build.args"),
    "--types --moduleSuffixes .native, --checkJs true",
  );
  const read = (...args: string[]) => sdkDeclarationProject(project, args, app);
  assert.equal(read("--checkJs")?.allowJs, true);
  assert.equal(read("@build.args")?.allowJs, true);
  assert.deepEqual(read("@build.args")?.moduleSuffixes, [".native", ""]);
  assert.equal(read("@build.args", "--checkJs", "false")?.allowJs, false);
  assert.equal(read("--allowJs", "false", "@build.args")?.allowJs, false);
  fs.writeFileSync(base, JSON.stringify({ compilerOptions: { allowJs: false } }));
  assert.equal(read("@build.args")?.allowJs, false);
  assert.equal(read("@build.args", "--allowJs", "null")?.allowJs, true);
  assert.equal(read("--allowJs", "true", "--checkJs", "false")?.allowJs, true);
});

test("SDK response limits are cumulative and partial arguments never confirm a ZIP", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-response-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const config = path.join(app, "sdk.json");
  fs.writeFileSync(config, JSON.stringify({ compilerOptions: { rootDir: "." }, files: [] }));
  const args = "--moduleSuffixes .first, @private.args";
  fs.writeFileSync(path.join(app, "build.args"), args);
  const nested = path.join(app, "private.args");
  const validate = () => {
    const project = sdkDeclarationProject(config, ["@build.args"], app);
    assert.ok(project);
    checkSdkDeclarations("unused", new Map([["index.d.ts", Buffer.from("export {};")]]), {
      entries: [{ name: "index.d.ts" }],
      project,
    });
  };
  const reject = (reason: string) =>
    assert.throws(
      validate,
      (error) =>
        error instanceof Error && error.message === `cannot verify SDK response file (${reason})`,
    );
  reject("read-failed");
  fs.writeFileSync(nested, "@build.args");
  reject("cycle");
  fs.writeFileSync(nested, "--moduleSuffixes .native,".padEnd(1024 * 1024 - args.length));
  validate();
  fs.appendFileSync(nested, " ");
  reject("size-limit");
});

test("CLI-only sources require their declarations inside the ZIP, including JS with allowJs", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-cli-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const file = path.join(app, "sdk.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ compilerOptions: { rootDir: ".", allowJs: true }, files: ["index.ts"] }),
  );
  fs.writeFileSync(path.join(app, "model.mdx.native.js"), "export default 1;");
  fs.writeFileSync(path.join(app, "model.mdx.native.d.ts"), "export {};");
  const project = sdkDeclarationProject(file, ["--moduleSuffixes", ".native,"], app);
  const declarations = new Map([
    ["index.d.ts", Buffer.from("export * from './out/index';")],
    ["out/index.d.ts", Buffer.from("export * from './model.mdx'; import './ambient.css';")],
    ["out/model.mdx.d.ts", Buffer.from("export {};")],
  ]);
  const validate = () =>
    checkSdkDeclarations(
      "unused",
      declarations,
      {
        entries: [{ name: "index.d.ts", source: path.join(app, "index.ts") }],
        compiledTypesFolder: "out",
        project,
      },
      app,
    );
  assert.throws(validate, /missing declaration out\/model\.mdx\.native\.d\.ts/);
  declarations.set("out/model.mdx.native.d.ts", Buffer.from("export {};"));
  validate();
});

test("CLI checks confine metadata to the app and known SDK siblings without traversing links", (t) => {
  const rootDir = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-links-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const app = path.join(rootDir, "app");
  const shared = path.join(rootDir, "shared");
  fs.mkdirSync(app);
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, path.join(app, "linked"), "dir");
  fs.symlinkSync("../shared", path.join(app, "relative"), "dir");
  fs.symlinkSync("..", path.join(app, "alias"), "dir");
  fs.symlinkSync("../../outside", path.join(app, "escape"), "dir");
  fs.symlinkSync("../shared/known.mdx.ts", path.join(app, "renamed.ts"));
  const lstat = t.mock.method(fs, "lstatSync");
  syncBuiltinESMExports();
  t.after(() => {
    lstat.mock.restore();
    syncBuiltinESMExports();
  });
  const declarations = new Map([
    ["index.d.ts", Buffer.from("export * from './out/app/index';")],
    ["out/shared/known.mdx.d.ts", Buffer.from("export {};")],
  ]);
  const validate = (request: string) => {
    declarations.set("out/app/index.d.ts", Buffer.from(`export * from '${request}';`));
    checkSdkDeclarations(
      "unused",
      declarations,
      {
        entries: [{ name: "index.d.ts" }],
        compiledTypesFolder: "out",
        project: {
          rootDir,
          sources: ["app/index.ts", "shared/known.mdx.ts"],
          hasCliOverrides: true,
          moduleSuffixes: [".native", ""],
        },
      },
      app,
    );
  };
  validate("../shared/known.mdx");
  assert.throws(() => validate("./renamed"), /missing declaration out\/app\/renamed.d.ts/);
  for (const link of ["linked", "relative"]) {
    // The declaration must still be in the lexical directory inside the ZIP.
    const plain = "out/app/" + link + "/known.mdx.d.ts";
    const native = "out/app/" + link + "/known.mdx.native.d.ts";
    const request = "./" + link + "/known.mdx";
    assert.throws(() => validate(request), /missing declaration/);
    declarations.set(plain, Buffer.from("export {};"));
    validate(request);
    declarations.set(native, Buffer.from("export {};"));
    assert.throws(() => validate(request), /shadows/);
  }
  assert.throws(() => validate("./escape/known.mdx"), /missing declaration/);
  assert.throws(() => validate("./alias/app/linked/other.mdx"), /missing declaration/);
  assert.throws(() => validate("../shared/other.mdx"), /missing declaration/);
  assert.throws(() => validate("./linked/other.mdx"), /missing declaration/);
  assert.throws(() => validate("../../outside.mdx"), /missing declaration/);
  const style = (request: string) => {
    declarations.set("out/shared/known.mdx.d.ts", Buffer.from(`import '${request}';`));
    validate("../shared/known.mdx");
  };
  style("./styles.module.css");
  const typed = path.join(shared, "styles.module.css.native.ts");
  fs.writeFileSync(typed, "export {};");
  assert.throws(
    () => style("./styles.module.css"),
    /missing declaration .*styles\.module\.css\.native/,
  );
  const output = "out/shared/styles.module.css.native.d.ts";
  declarations.set(output, Buffer.from("export {};"));
  style("./styles.module.css");
  fs.unlinkSync(typed);
  assert.throws(() => style("./styles.module.css"), /stale declaration/);
  fs.writeFileSync(path.join(shared, "styles.module.css.native.d.ts"), "export {};");
  style("./styles.module.css");
  fs.symlinkSync("../blocked.ts", path.join(shared, "linked.css.native.ts"));
  assert.throws(() => style("./linked.css"), /missing declaration/);
  assert.throws(() => style("../other.css"), /missing declaration/);
  assert.throws(() => style("./nested/other.css"), /missing declaration/);
  assert.throws(() => validate("../shared/other.css"), /missing declaration/);
  const inspected = lstat.mock.calls.map(({ arguments: [file] }) => String(file));
  assert.ok(inspected.includes(path.join(shared, "styles.module.css.native.ts")));
  assert.ok(!inspected.some((file) => file.includes("other.css") || file.includes("blocked.ts")));
  assert.ok(inspected.includes(path.join(shared, "known.mdx.native.ts")));
  assert.ok(inspected.includes(path.join(app, "linked")));
  for (const link of ["linked", "relative", "alias", "escape"])
    assert.ok(!inspected.some((file) => file.startsWith(path.join(app, link) + path.sep)));
  assert.ok(inspected.every((file) => file === rootDir || file.startsWith(rootDir + path.sep)));
  assert.ok(!inspected.some((file) => file.includes("other.mdx") || file.includes("outside.mdx")));
});

test("chained file and directory aliases need their lexical outputs and link cycles stay bounded", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-link-chain-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  fs.mkdirSync(path.join(app, "real"));
  fs.writeFileSync(path.join(app, "real", "model.mdx.ts"), "export default 1;");
  fs.symlinkSync("real", path.join(app, "alias"), "dir");
  fs.symlinkSync("alias", path.join(app, "linked"), "dir");
  fs.symlinkSync("real/model.mdx.ts", path.join(app, "alias.ts"));
  fs.symlinkSync("alias.ts", path.join(app, "model.mdx.ts"));
  fs.symlinkSync("loop", path.join(app, "loop"), "dir");
  const declarations = new Map([
    ["index.d.ts", Buffer.from("export * from './out/index';")],
    ["out/real/model.mdx.d.ts", Buffer.from("export {};")],
  ]);
  const validate = () =>
    checkSdkDeclarations(
      "unused",
      declarations,
      {
        entries: [{ name: "index.d.ts" }],
        compiledTypesFolder: "out",
        project: { rootDir: app, sources: ["index.ts", "real/model.mdx.ts"] },
      },
      app,
    );
  for (const request of ["model.mdx", "linked/model.mdx"]) {
    declarations.set("out/index.d.ts", Buffer.from(`export * from './${request}';`));
    assert.throws(validate, /missing declaration/);
    declarations.set("out/" + request + ".d.ts", Buffer.from("export {};"));
    validate();
  }
  declarations.set("out/index.d.ts", Buffer.from("export * from './loop/model.mdx';"));
  assert.throws(validate, /missing declaration/);
});

test("a broken local symlink cannot shadow the actual CLI fallback", (t) => {
  const app = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-dangling-"));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  fs.symlinkSync("absent.ts", path.join(app, "model.native.ts"));
  const declarations = new Map([
    ["index.d.ts", Buffer.from("export * from './model';")],
    ["model.d.ts", Buffer.from("export {};")],
  ]);
  const validate = () =>
    checkSdkDeclarations(
      "unused",
      declarations,
      {
        entries: [{ name: "index.d.ts" }],
        project: {
          rootDir: app,
          sources: ["index.ts", "model.ts"],
          hasCliOverrides: true,
          moduleSuffixes: [".native", ""],
        },
      },
      app,
    );
  validate();
  declarations.set("model.native.d.ts", Buffer.from("export {};"));
  assert.throws(validate, /shadows/);
});

test("a suffixed SDK directory index also permits checking its file alternative", (t) => {
  const rootDir = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-index-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const app = path.join(rootDir, "app");
  fs.mkdirSync(app);
  fs.mkdirSync(path.join(rootDir, "shared"));
  const config = path.join(app, "sdk.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: { rootDir: "..", moduleSuffixes: [".native", ""] },
      files: ["index.ts", "../shared/index.native.ts"],
    }),
  );
  const project = sdkDeclarationProject(config, ["--allowJs"], app);
  const declarations = new Map([
    ["out/app/index.d.ts", Buffer.from("export * from '../shared';")],
    ["out/shared/index.native.d.ts", Buffer.from("export {};")],
  ]);
  const validate = () =>
    checkSdkDeclarations(
      "unused",
      declarations,
      {
        entries: [{ name: "out/app/index.d.ts" }],
        compiledTypesFolder: "out",
        project,
      },
      app,
    );
  validate();
  declarations.set("out/shared/index.native.d.ts", Buffer.from("export * from './icon.svg?url';"));
  validate();
  declarations.set("out/shared/index.native.d.ts", Buffer.from("export * from './model.mdx';"));
  assert.throws(validate, /missing declaration/);
  fs.writeFileSync(path.join(rootDir, "shared.native.ts"), "export {};");
  assert.throws(validate, /missing declaration out\/shared\.native\.d\.ts/);
});

test("SDK declarations validate triple-slash references without loading packages or host files", () => {
  const entry = `/// <reference types="node" />
/// <reference preserve="true" path="globals.d.ts" />
/// <reference types="./local" />
export {};`;
  const files = { "index.d.ts": entry, "globals.d.ts": "declare const a: number;" };
  assert.throws(() => check({ "index.d.ts": entry }), /missing declaration globals\.d\.ts/);
  assert.throws(() => check(files), /missing declaration local\.d\.ts/);
  check({ ...files, "local.d.ts": "export {};" });
  assert.throws(
    () => check({ "index.d.ts": "export * from '../outside';" }),
    /missing declaration/,
  );
});

test("mandatory SDK graph validation still runs when an oversized archive skips its optional index", async (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "mf-sdk-zip-check-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const decoder = path.join(root, "node_modules/adm-zip");
  fs.mkdirSync(decoder, { recursive: true });
  fs.writeFileSync(path.join(root, "model.d.ts"), "export {};");
  fs.writeFileSync(
    path.join(decoder, "index.js"),
    `
const fs = require("node:fs");
const path = require("node:path");
module.exports = class {
  getEntries() { return ["index.d.ts", "barrel.d.ts", "other.bin"].map(entryName => ({ entryName, isDirectory: false })); }
  extractAllTo(dir) {
    fs.writeFileSync(path.join(dir, "index.d.ts"), "export * from './barrel';");
    fs.writeFileSync(path.join(dir, "barrel.d.ts"), "export type Data = import('./model').Data;");
    fs.writeFileSync(path.join(dir, "other.bin"), "");
    fs.truncateSync(path.join(dir, "other.bin"), ${MAX_ARCHIVE_INDEX_EXPANDED_BYTES + 1});
  }
};
`,
  );
  let indexed = false;
  await assert.rejects(
    verifyArchiveBytes(
      Buffer.from([80, 75, 3, 4]),
      root,
      async () => {
        indexed = true;
      },
      undefined,
      true,
      { entries: [{ name: "index.d.ts" }] },
    ),
    (error) =>
      error instanceof DiagnosticError &&
      error.details.reason === "archive-invalid" &&
      error.message.includes("missing declaration model.d.ts"),
  );
  assert.equal(indexed, false);
});
