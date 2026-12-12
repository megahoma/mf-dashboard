# MF Dashboard

[English](README.md) | [Русский](README.ru.md)

MF Dashboard is a VS Code extension for working with Module Federation microfrontends. From the MF Dashboard panel, you can monitor applications and their remote dependencies, start local applications, update types, and open configurations and manifests.

![MF Dashboard showing the dependency tree, connection details, consumers, and @mf-types checks](media/dashboard.png)

## Installation

1. `.vsix`: install from [GitHub Releases](https://github.com/megahoma/mf-dashboard/releases).

## Features

1. **Local graph** of discovered microfrontend configurations.
2. **Work with multiple projects** in one VS Code window.
3. **Tree or flat list** of microfrontends. In the flat list, use **View & Sort** to sort by name or port. The selected sort is checked and saved for the workspace.
4. **Periodic checks** of ports, manifests, and types ZIP archives.
5. **Availability checks** for external manifests.
6. **Start local applications** through `package.json` scripts.
7. **Update and rebuild types**: download consumer `@mf-types` and generate types for local producers.
8. **Navigation from Details or the context menu** to configurations, the types directory, and the JSON manifest.
9. **URL and types diagnostics in Problems** with links to the consumer configuration or workspace settings.

### Statuses and diagnostics

| Status                      | Meaning                                                                          |
| --------------------------- | -------------------------------------------------------------------------------- |
| `listening`                 | The local app's port is open.                                                    |
| `stopped`                   | The local port is closed.                                                        |
| `port unknown`              | No local port could be resolved from the configuration.                          |
| `types not rebuilt`         | Producer sources are newer than the types ZIP and the settle period has elapsed. |
| `types not updated`         | The consumer's types are missing or do not match the remote ZIP.                 |
| `URL error`                 | The URL is empty, has unresolved variables, or is not HTTP(S).                   |
| `non-local URL`             | A link to a local app points to another host.                                    |
| `different port`            | The link URL points to a different port.                                         |
| `reachable` / `unreachable` | An external manifest answered or failed to answer.                               |

The tree shows the local port and connection status. Selecting a microfrontend updates **Details**. If the section is collapsed, expand it manually. You can see the manifest's availability, copy its URL, and open the manifest preview once it responds. **Consumers** lists all detected microfrontends that directly depend on the selected one. Select a consumer to see its details.

The **@mf-types** section at the bottom shows two checks for each dependency. **Server comparison** tells you whether the installed types match the ZIP served by the remote. **Source check** tells you whether the ZIP is current with the local producer's sources. If the local microfrontend is stopped, the panel prompts you to start it. Disabling a producer's `generateTypes` disables its source check and rebuild. Consumer types can still be checked, and **Fetch @mf-types** works while the consumer is stopped.

**Update @mf-types across the workspace** opens **@mf-types Build** and runs the workspace build. To rebuild a single microfrontend, use its row action. This prepares its dependencies and rebuilds its own types where applicable. Use the workspace action to also install updated types in its consumers. If the remote manifest is unavailable, the build can use a freshly built ZIP from a unique local producer with the same name. Rows show progress and errors, and independent builds continue after a failure. **Show results from the last @mf-types update** opens the latest report for this workspace.

URL issues and unreachable external manifests appear as warnings in Problems. Types issues appear as information. Build errors with a known source file also appear in Problems.

Set `mf-dashboard.types.buildConcurrency` above `1` to build independent microfrontends in parallel. Each app waits for the ZIPs it needs. Builds with custom commands, overlapping app folders, or a possible local fallback for a remote manifest run sequentially. A generator with an `afterGenerate` hook or unverified output paths runs with exclusive access.

On macOS and Linux, a verified local `tspc` from ts-patch 3 can also run in parallel when the SDK uses TypeScript 5, including with `typescript-transform-paths` 3. For DTS SDK 2.9.0 and 2.9.1, the worker pins the checked plugins in a private config used by the SDK emit. If it cannot verify that this config preserves the SDK project, or it encounters another SDK version, it retries with exclusive access. Each generation uses its own temporary directory and patch cache.
When the SDK uses TypeScript 7 or a TypeScript installation patched on disk by ts-patch, built-in generation runs with exclusive access for both `tsc` and `tspc`.

Set `mf-dashboard.types.experimentalTsPatchCache` to `true` to share a verified ts-patch snapshot within one rebuild, including with `buildConcurrency: 1`. Eligible `tspc` jobs use the same isolation checks in both modes and get private copies. If a job fails the isolation checks, the built-in generator retries it on the standard SDK path.

Set `mf-dashboard.types.experimentalTspcApi` to `true` in VS Code to try the read-only Compiler API probe for verified `tspc` builds that retain their declarations. The next rebuild reads the setting. The `MF_DASHBOARD_EXPERIMENTAL_TSPC_API=true` environment variable can also enable the probe. The Debug event `types.rebuild.tspc-api` shows `settingEnabled`, the environment flag in the host and worker, and the decision. Debug timings show `tspc-files-api` and any fallback to `--listFilesOnly`. The A/B script accepts `--compiler-api-ab` to compare both probes with cold and preseeded ts-patch caches.

In **@mf-types Build**, the `⋯` menu opens the build log, switches the layout, and resets the workspace's ZIP reuse records. For a cold and warm ZIP-cache measurement, leave `mf-dashboard.types.useBuildCache` enabled, choose **Reset build cache**, and run the workspace build twice.

Set `mf-dashboard.types.useBuildCache` to `false` to regenerate types for every selected app that exposes them. When you turn it back on, the built-in `tsc` generator can reuse verified ZIPs produced while caching was off. For supported `tspc` builds, the first build after re-enabling the cache regenerates the ZIP and records its inputs and outputs. The next unchanged build can reuse it. Rebuilding an individual app explicitly regenerates its ZIP and can reuse its dependencies.

The **MF Dashboard** output channel logs per-app timings under `types.rebuild.all.app`. Compiler discovery, input hashing and transformer checks are included in `inputsMs`. The process time includes worker startup and exit, cleanup and verification before publication. For elapsed app time, count that verification once, within generation. The `types.rebuild.local-dependency.profile` event shows how much of a dependency's elapsed time went to reading the ZIP, checking the installed tree, checking the archive and writing types.

`types.rebuild.all.plan` logs the requested and effective concurrency and the reason for sequential scheduling. At Debug level, `types.rebuild.all.generation.started` and `.finished` show each generation attempt, including exclusive retries, on the same timeline. The `check` field in `types.rebuild.all.exclusive` identifies the isolation check that required an exclusive retry.

In the @mf-types Build tree, the time next to “Reused from cache” shows when the extension verified and reused the ZIP. The tooltip and report also show when the archive was built. The `types.rebuild.all.archive` Debug event includes the first 12 characters of the ZIP’s SHA-256 hash (`zipId`), the build time (`builtAtMs`, when known) and the reuse time (`reusedAtMs` on cache hits). Both timestamps use Unix milliseconds.

`inputsMs` counts elapsed time spent checking inputs, including the final checks of the compiler graph and output paths before emit. On a ZIP cache hit, plain `tsc` still lists and fingerprints its inputs and the extension verifies the ZIP. A hit skips output preparation. Debug events named `types.rebuild.input-timing` show each operation's `startMs` and `endMs` relative to the start of that worker's generation attempt. For `tspc`, the npm runtime check finishes before the SDK scans the project. The `input*Ms` breakdowns can overlap, so adding them together can count the same time twice. In npm workspaces, `npm-script-shell` can report `succeeded=false` when npm returns `ENOWORKSPACES`. The following `npm-prefix` and `npm-root-script-shell` steps check the shell at the workspace root.

At Debug level, `types.rebuild.tspc-cache` logs cache hits, misses, snapshot writes and fallbacks by app. `keyMs`, `copyMs` and `storeMs` show the cost of checking the toolchain, copying and saving the snapshot. If the first `--listFilesOnly` probe fails with a reused snapshot, it retries with an empty private cache. The `action=rejected` event identifies the key that subsequent processes skip for the rest of the rebuild. `types.rebuild.tspc-cache.batch` logs snapshot directory setup and cleanup.

With DTS SDK 2.9.0 or 2.9.1 and TypeScript 5, supported incremental `tsc` and `tspc` builds that use the SDK default path get private `.tsbuildinfo` files even when `useBuildCache` is off. Before writing declarations directly, Dashboard clears the SDK’s standard incremental state in `node_modules/.cache/mf-types/.tsbuildinfo` so a later SDK build sees the change. This step never follows links. A ZIP cache hit leaves that file intact.

> **Warning.** If you switch between the SDK’s default `tsBuildInfoFile` path and a custom path while sharing one output directory, stale declarations can remain on disk and end up in the ZIP even when the build succeeds. Set a separate `dts.generateTypes.outputDir` for each configuration.

Dashboard runs the original SDK command exclusively and skips ZIP caching if the project controls the incremental state or Dashboard cannot verify the settings. The SDK keeps the path you configured. Debug shows why Dashboard chose this mode, even after source changes.

Even a forced rebuild can leave broken references in the ZIP if the incremental compiler skips a deleted declaration. For these SDK builds, Dashboard follows relative imports, re-exports and local type references inside the ZIP. When the SDK's temporary compiler project is available, Dashboard checks each public re-export against the current `exposes` mapping. This catches stale entries even when the previous target still exists.

Dashboard compares the source TypeScript selects with the declaration a consumer will find in the ZIP. With `moduleSuffixes: [".native", ""]`, an import of `./model` prefers `model.ts` over `model.native.tsx`. An explicit `./model.jsx` import reverses that order. With `moduleResolution` set to `node` or `node10`, TypeScript checks all TypeScript candidates, including a directory's `index.ts`, before JavaScript files.

The check accounts for inherited settings, CLI overrides and the implicit `allowJs` from `checkJs`. An import of `./model.mdx` that resolves to `model.mdx.ts` requires `model.mdx.d.ts`, even if the SDK excludes Markdown and MDX files.

When checking dependencies inside a ZIP, Dashboard can read the text of a file or directory symlink to match an import to an SDK source without traversing the link. The ZIP must contain the declaration at the path used by the import. Dashboard rejects ambiguous results.

Outside the app, Dashboard checks metadata within `rootDir` for variants of SDK-listed sources, including file and directory index candidates. If one of these sources imports a stylesheet in the same directory, Dashboard also checks for typed variants of that stylesheet. This lets a shared module use `./styles.module.css` while still requiring a declaration if CLI options select `styles.module.css.native.ts`.

Asset imports such as `./icon.svg?url` can use ambient declarations. Dashboard checks the full import path for typed sources and declarations before applying this exception. If compiler arguments disable declaration emit or redirect it away from the SDK's expected paths, Dashboard runs the original command and rejects the unverified ZIP. This protects consumers from files left over from an earlier build.

Only files in the ZIP can satisfy local references. Dashboard skips external packages and rejects missing declarations or stale files that take precedence over the expected declaration. If this happens, run the project's clean build to regenerate the declarations and incremental state together. The compiler retains control of your custom `tsBuildInfoFile`.

- `custom-build-info` means the project or command line explicitly sets `tsBuildInfoFile`.
- `compiler-response-file` means the command uses an argument file such as `tsc @build.args`. Dashboard leaves the SDK command unchanged. It checks up to 16 levels of argument files, including the first file, and 1 MiB in total. If either limit is exceeded, a cycle occurs or a file cannot be read, Dashboard rejects the unverifiable ZIP and reports the reason.
- `compiler-config-unverified` means Dashboard could not read or parse the project settings. It recognizes UTF-8 and BOM-marked UTF-16 in either byte order.
- `sdk-context-unverified` means Dashboard could not confirm that the SDK context and the application directory are the same. A trailing slash alone does not change the directory.

An explicit rebuild or disabled cache takes precedence in `cacheReason` and reports `forced-rebuild` or `cache-disabled`, respectively.

If a `tspc` ZIP check reports `cacheReason=compiler-unverified`, look for `cacheDetail` in Debug. The value `tspc-zip-inputs` indicates a failed input read. The value `tspc-zip-check-emit` means the compiler could not verify the retained declarations.

For exclusive builds with `useBuildCache` off, Debug shows `retained-types-config` when checking SDK defaults in the project config and `retained-types-sdk` when the SDK must resolve the settings.

ZIP reuse for the built-in `tsc` generator uses the same cache key as version `0.2.0`. With `useBuildCache` enabled, a prototype also checks ZIP reuse for isolated `tspc` with TypeScript 5.9.3, ts-patch 3.3.0 and supported retained declarations. It checks compiler and SDK inputs and compares a read-only compiler emit with the retained declaration bytes before reusing a ZIP. The sole root and sole sink of a parallel build graph can also reuse ZIPs. They keep exclusive access and run the same isolation checks. A successful reuse logs `mode=exclusive` and `cached=true` in `types.rebuild.all.generation.finished`. An exclusive SDK retry after a failed isolation check always rebuilds. Custom build commands and generators with `afterGenerate` still run on each build. When the log reports `cacheReason=compiler-unverified`, `cacheDetail` distinguishes unsupported configurations and failed compiler probes.

## Detection

**Find microfrontends** scans for these config files:

| Config family     | File name                    |
| ----------------- | ---------------------------- |
| Module Federation | `module-federation.config.*` |
| Webpack           | `webpack.config.*`           |
| Rspack            | `rspack.config.*`            |
| Rsbuild           | `rsbuild.config.*`           |
| Rslib             | `rslib.config.*`             |
| Vite              | `vite.config.*`              |

Supported extensions are `.mjs`, `.cjs`, `.js`, `.mts`, `.cts`, `.ts`, `.jsx`, and `.tsx`. Discovery uses Babel to read source without executing the config. It recognizes `pluginModuleFederation`, `ModuleFederationPlugin`, and `createModuleFederationConfig`, constants, aliases, object spreads, static expressions, and synchronous helpers with statically known `if` and `switch` branches. Relative named/default/namespace imports, local JSON, and local re-exports are supported within the same package. The project's TypeScript version does not affect discovery. Async helpers, dynamic imports, package helpers, and tsconfig path aliases remain unresolved.

Discovery uses the dev context for Rsbuild and Vite config functions. It reads literal environment assignments from a simple start script, including scripts prefixed with `cross-env`. It can statically read a selected `.env` file in the config directory through `dotenv.parse`.

For Rslib, discovery reads one statically resolvable `format: 'mf'` profile, using `NODE_ENV=development` by default. It reads the profile's federation plugin and merges the relevant settings with the top-level config. When the plugin omits `dts`, types are enabled if the library has a `tsconfig.json`. Use `scripts.start` to select the project's `rslib mf-dev` script if it has a custom name.

When discovery follows an Rslib launcher, it loads dotenv files from the selected config's package if that package contains the launcher or is a project below the launcher's directory.
Reads tied to a verified config directory use a local helper. On Windows the helper uses Windows PowerShell. If system policy blocks the helper, the affected dotenv reads are skipped.

A simple start script can select a config with `--config`. Discovery uses `mf-dashboard.scripts.start`, which new app entries inherit. Set `configFile` on an app entry to select a file explicitly. The path is relative to the app folder and takes precedence over the script.

The local port comes from `server.port` or `devServer.port`. Remote URLs may use `process.env` or `import.meta.env` values from `.env.<mode>` and `.env.<mode>.local`, with the local file taking precedence. When discovery recognizes a Vite start script, it resolves `process.env` from literal assignments in the script and uses Vite's default `NODE_ENV` when the script leaves it unset. The default manifest path is `/mf-manifest.json`.

After cloning, run **Find microfrontends** once. It generates `.mf-dashboard/graph.json` and adds an ignore rule in `.mf-dashboard/.gitignore`. The graph is a local cache. On later opens, the dashboard renders the saved graph and starts background checks when polling is enabled. **Refresh** updates statuses using the graph. **Find microfrontends** is available in the toolbar to rebuild it.

With `mf-dashboard.probeIntervalMs: 0`, saving source files also skips automatic type checks, even when `mf-dashboard.types.autoCheck` is enabled.

The graph stores relative paths, resolved URLs and checksums of relevant inputs, including local dotenv files. Run **Find microfrontends** after editing a config or local dotenv file to update the graph. Explicit types rebuilds read the current build configs and launcher environment.

Discovery skips `node_modules`, `.git`, `dist`, `.mf-dashboard`, `@mf-types`, and `mf-dashboard.ignorePaths`. It writes one graph per workspace folder. Federation names and workspace-folder names must be unique. A conflicting search preserves the saved graph.

Probe cycles share manifest requests and ZIP downloads by URL. Later cycles use `If-Modified-Since` when available and reuse ZIP hashes on 304.

When you check `@mf-types`, the extension compares types installed by Rsbuild in watch mode or by another tool against the published ZIP. Run **Refresh** or **Check @mf-types** to check manually, or set `mf-dashboard.types.autoCheck` to `true` for automatic checks. The comparison may download the archive again when its hash or the installed files change. It records a match as a confirmed installation, reuses unchanged results and leaves the consumer's type files intact.

Producer sources follow `files`, `include`, `exclude`, and inherited settings from the selected tsconfig. Explicit `files` entries are included even with an empty `include`. Declaration files, downloaded types, output directories, and files outside the app or reached through symlinks are omitted. An unreadable or invalid tsconfig leaves the type estimate unknown.

With automatic type checks enabled, saving an included `.ts` or `.tsx` source in VS Code refreshes the local types estimate immediately and after `typesSettleMs`. The save check uses local files and archive comparisons already in memory. Periodic probes also cover changes outside the editor. Cache entries use file size and mtime, so an edit preserving both may leave the previous result cached.

## Supported package versions

| Package                             | Version / scope                                |
| ----------------------------------- | ---------------------------------------------- |
| VS Code                             | `^1.90.0`, required by the extension manifest. |
| `@module-federation/enhanced`       | `2.9.1`                                        |
| `@module-federation/rsbuild-plugin` | `2.9.1`                                        |

Built-in type generation uses the Module Federation API through project-local packages. For Rsbuild it loads the config and captures plugin options. For Rslib it reads the MF profile statically and passes its options to the same generator. Detection alone does not guarantee built-in type generation for other bundlers.

Package versions are not checked against a semver matrix at runtime. Compatibility with other versions is not established. If built-in generation cannot use your config or plugin API, set `mf-dashboard.commands.rebuildTypes` to your project's generation command. Discovery itself does not require these packages to be loaded.

## Settings

All settings use the `mf-dashboard.*` namespace.

| Setting                               | Default       | Description                                                                                                                                                                                                                  |
| ------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mf-dashboard.envMode`                | `development` | Selects `.env.<mode>` and `.env.<mode>.local` during discovery. A mode from a recognized start script can take precedence.                                                                                                   |
| `mf-dashboard.structure`              | `tree`        | Default layout of the main tree. Values are `tree` and `flat`.                                                                                                                                                               |
| `mf-dashboard.types.structure`        | `tree`        | Default layout of the build view. Values are `tree` and `flat`.                                                                                                                                                              |
| `mf-dashboard.language`               | `auto`        | Language of the extension's labels, Details, action tooltips, and context menu. `auto` follows the VS Code display language. Set `en` or `ru` to override it.                                                                |
| `mf-dashboard.ignorePaths`            | `[]`          | Additional scan exclusions. A folder name matches at any depth. A relative path excludes that subtree. An explicit `apps` entry can include an excluded folder.                                                              |
| `mf-dashboard.extraManifestUrls`      | `[]`          | External manifest URLs shown as root rows. Only valid HTTP(S) URLs are requested.                                                                                                                                            |
| `mf-dashboard.packageManager`         | `auto`        | Start command manager: `auto`, `npm`, `pnpm`, `yarn`, or `bun`.                                                                                                                                                              |
| `mf-dashboard.probeIntervalMs`        | `5000`        | Delay between background checks in milliseconds (minimum `1000`). Set to `0` to check statuses only with **Refresh** or **Check @mf-types**.                                                                                 |
| `mf-dashboard.types.buildConcurrency` | `1`           | Maximum simultaneous @mf-types builds per window.                                                                                                                                                                            |
| `mf-dashboard.types.useBuildCache`    | `true`        | Reuse up-to-date ZIPs when building @mf-types.                                                                                                                                                                               |
| `mf-dashboard.types.autoCheck`        | `false`       | Set to `true` to check types automatically. By default, ports and manifests update in the background and types are checked on **Refresh** or **Check @mf-types**.                                                            |
| `mf-dashboard.typesSettleMs`          | `15000`       | Grace period in milliseconds after a source edit before stale types are reported. Set `0` to report immediately.                                                                                                             |
| `mf-dashboard.terminal.reveal`        | `true`        | Show the terminal when starting an app. With `false`, the script still runs.                                                                                                                                                 |
| `mf-dashboard.scripts.start`          | `dev`         | `package.json` script key for Start when the app has no override.                                                                                                                                                            |
| `mf-dashboard.commands.rebuildTypes`  | `""`          | Custom type generation command. An empty string uses the plugin API. Supports `{folder}`, `{name}`, `{port}`, and `{tsconfig}`.                                                                                              |
| `mf-dashboard.commands.refetchTypes`  | `""`          | Custom remote types download command. An empty string uses the built-in download. Use `{typesFolder}` for the consumer's types directory. The result is checked against the ZIP, and the command times out after 60 seconds. |
| `mf-dashboard.apps`                   | unset         | Optional per-app overrides read by **Find microfrontends**. Discovery can populate the graph automatically.                                                                                                                  |

Toolbar layout choices are saved for the workspace and take precedence over the defaults. Run **Find microfrontends** after changing a discovery setting such as `envMode`, `ignorePaths`, `scripts.start`, or `apps` to update the saved graph.

Example manual override for a project with a custom config and types ZIP.

```json
{
  "mf-dashboard.apps": {
    "shell": {
      "path": "apps/shell",
      "configFile": "build/rsbuild.custom.ts",
      "typesZipPath": "dist/@mf-types.zip",
      "scripts": { "start": "dev" }
    }
  }
}
```

`path` is relative to the workspace folder. In a multi-root workspace, `workspaceFolder` selects that folder by name. `configFile` is relative to the app and takes precedence over the config selected by its start script. `manifestPath` overrides the detected manifest route. `typesZipPath` identifies the ZIP produced by a custom build command, relative to the app. An app's `scripts.start` overrides the global setting.

`commands.refetchTypes` also accepts `{folder}`, `{name}`, `{port}`, and `{tsconfig}` for the consumer. The build installs ZIP archives from local builds directly.

With `packageManager: auto`, Start reads the root `packageManager` field, then checks `pnpm-lock.yaml`, `yarn.lock`, `bun.lock` / `bun.lockb`, and `package-lock.json`, falling back to npm. The command is `<manager> run <script>`; a missing script or invalid script key starts no process.

## License

[MIT](LICENSE).
