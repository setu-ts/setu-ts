/**
 * The project renderer — every file a scaffolded project is made of.
 *
 * Extracted from `commands/new.ts` because a workspace MEMBER is a scaffolded
 * project too: `setu new` and `setu generate app` both render one, and a second
 * copy of this file would be ~700 lines of duplicated logic (AI_GUIDELINES
 * §11.1). The command layer keeps flag parsing, the refusals, and the write
 * pipeline; everything that turns a {@linkcode TemplateHost} into files lives
 * here.
 *
 * @module
 */

import {
  firstSignalLines,
  flushWaitLine,
  NODE_FLUSH_BLOCK,
  stopRequestedLine,
} from './entry-flush.ts';
import { runtimeEnvRead } from './env-fallback.ts';
import {
  TELEMETRY_PRELOAD_CONTENTS,
  TELEMETRY_PRELOAD_FLAG,
  TELEMETRY_PRELOAD_PATH,
} from './telemetry-preload.ts';
import { renderFullStackDevEntry } from './full-stack-build-files.ts';
import { CONFIG_EXPORT, CONFIG_MODULE, VERSION, type TargetRuntime } from '../constants.ts';
import { siteUrl } from '../utils/repository-links.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { renderDockerfile, renderDockerignore } from '../workspace/compose.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';
import { BUNFIG_FILE } from '../workspace/library.ts';
import { renderDevtoolSources, withSourceArgs } from '../devtool/sources.ts';
import { renderPluginCall } from '../utils/render-call.ts';
import type {
  AppFactoryRenderContext,
  AppFactoryWiring,
  EnvVariable,
  LocalImport,
  MiddlewareWiring,
  PackageImport,
  RuntimeSwap,
  ServedRoute,
  TemplateHost,
  TemplateManifest,
  Wiring,
  WorkerExport,
  WorkerExportRoute,
} from './registry.ts';
import { packagesOf } from './registry.ts';
import { nodeDotenvFlags, renderConfigOptions } from './env-file.ts';
import {
  ENV_TEST_FILE,
  ENV_TEST_IGNORE_LINE,
  envTestFlag,
  withTestSecrets,
} from './env-test-file.ts';
import { defaultLogger, withLogger } from './logger.ts';
import {
  DENO_CLI_IMPORTS,
  GENERATED_LINE_WIDTH,
  renderReleaseAgeBunInstall,
  renderReleaseAgeNpmrc,
  rootManifestSettings,
} from './root-settings.ts';
import { wrapProse } from '../utils/wrap-prose.ts';
import {
  renderEquals,
  testHarnessFor,
  renderTestServer,
  renderAppE2e,
  renderTestAppSupport,
  APP_SUPPORT_PATH,
} from '../schematics/test-harness.ts';
import { frameworkSpecifier } from './framework-specifier.ts';
import { isWorkerNameSafe } from '../utils/names.ts';
import { generateSecret } from './secret.ts';
import {
  NPM_TOOLING_DEV_DEPENDENCIES,
  NPM_TOOLING_SCRIPTS,
  npmToolingFiles,
} from './npm-tooling.ts';
import {
  seamFiles,
  seamLocalImports,
  seamPluginSpreads,
  seamSetupCalls,
  withPluginOptionSeams,
} from './seam.ts';

/**
 * The version-pinned package runner for a generated project's target runtime.
 *
 * @param runtime - The generated project's runtime
 * @returns A command prefix that resolves this CLI's version
 */
export function cliInvocation(runtime: TargetRuntime): string {
  const runner =
    runtime === 'deno' ? 'deno run -A --no-lock npm:' : runtime === 'bun' ? 'bunx ' : 'npx ';
  return `${runner}@setu-ts/cli@${VERSION}`;
}

/**
 * The devtool composition parameter every generated factory accepts as its
 * SECOND parameter, rendered as source. The type matches the shape the M98b
 * documentation publishes, so a hand-written composition and an emitted one
 * are the same shape — which is what lets `setu devtool enable` recognize the
 * parameter textually. Underscore-prefixed per target where nothing reads it;
 * this constant carries the readable name.
 */
const DEVTOOL_PARAMETER =
  'devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },';

/**
 * The per-project Compose file a broker-selected project carries, starting the
 * backing services its selected transports connect to.
 *
 * Declared HERE and imported by `templates/broker.ts`, so the renderer that
 * names the file in the generated README and the overlay that emits it cannot
 * disagree about where it lives.
 */
export const BROKER_COMPOSE_FILE = 'docker/compose.yaml';

/**
 * Where the entry module gets the port it binds, when it does not read `PORT`.
 *
 * A standalone project reads `PORT` from the environment, defaulting to `3000`,
 * set by whatever starts the process (X4-10). NOT from the emitted `.env`:
 * `ConfigPlugin({ envFilePath })` loads that into its own store, never into
 * `runtime.env`, and this expression is evaluated before any plugin registers.
 * Bun happens to auto-load `.env` into `process.env`; Deno and Node do not, so
 * the portable answer is the process environment. A workspace member does
 * NOT: its port is allocated by the CLI and has to be the SAME datum its
 * siblings dial, so the entry imports it from the generated discovery module
 * rather than taking an environment override that could drift from the map.
 */
export interface EntryPort {
  /** A workspace member's allocated loopback inspector port. */
  readonly inspectPort?: number;
  /** The identifier the entry imports, e.g. `SERVICE_PORT`. */
  readonly symbol: string;
  /** The module specifier to import it from, e.g. `./src/discovery/services.ts`. */
  readonly from: string;
}

/**
 * Renders a middleware wiring's `add()` options as source, including the
 * leading comma.
 *
 * Always emits both fields: a middleware's pipeline position is never
 * incidental, and `MiddlewareWiring.addOptions` is required precisely so this
 * cannot degrade to a bare `add()` at the default priority of 500.
 *
 * @param options - The wiring's declared position and name
 * @returns Source for the second argument to `app.middleware.add(...)`
 */
function renderAddOptions(options: MiddlewareWiring['addOptions']): string {
  return `, { priority: ${options.priority}, name: '${options.name}' }`;
}

/**
 * A {@linkcode TemplateHost} with every optional member filled in and the
 * project's feature choices already applied.
 *
 * One normalization site rather than a `?? []` at each of nine read sites: the
 * renderer and the manifest writer must agree about what the project contains,
 * and a default applied in one of them and forgotten in the other is invisible
 * until a generated project fails to compile.
 */
export interface ResolvedHost {
  /** Connector port, read by the generated README. */
  readonly devtoolPort?: number;
  /**
   * Operational facts a selected transport contributes to the generated README.
   *
   * Appended by {@linkcode withBrokerArgs}/{@linkcode withQueueArgs} from
   * `TransportSpec.connection.note`. Declared internal: the workspace root README
   * reads the spec directly, while a standalone project has no spec left at
   * render time, so the overlay carries the text forward.
   */
  readonly transportNotes?: readonly string[];
  readonly plugins: readonly Wiring[];
  /** Module exports the Workers entry declares beside `fetch`. */
  readonly workerExports: readonly WorkerExport[];
  /** Lines appended verbatim to the Workers entry, for a re-exported DO class. */
  readonly entryReExports: readonly string[];
  /** TOML appended to the generated `wrangler.toml`. */
  readonly wranglerToml: NonNullable<RuntimeSwap['wranglerToml']>;
  readonly middleware: readonly MiddlewareWiring[];
  readonly localImports: readonly LocalImport[];
  readonly packageImports: readonly PackageImport[];
  readonly files: readonly GeneratedFile[];
  readonly pluginSpreads: readonly string[];
  readonly setupCalls: readonly string[];
  /**
   * Tasks merged into the generated `deno.json` beyond `start`.
   *
   * A workspace transport contributes these — the gRPC arm needs a `proto:gen`
   * task, because the descriptors `grpc.addService` takes come from a compiler
   * rather than from the CLI.
   */
  readonly extraTasks: Readonly<Record<string, string>>;
  /**
   * Import-map entries merged into the generated `deno.json` beyond the framework
   * pins — what a transport-contributed file needs in order to compile.
   */
  readonly extraImports: Readonly<Record<string, string>>;
  /**
   * npm `dependencies` merged into a generated `package.json` beyond the
   * framework pins — the client a selected broker, queue or RPC transport loads
   * (see `client-dependencies.ts`).
   */
  readonly extraDependencies: Readonly<Record<string, string>>;
  /** npm `scripts` merged into a generated `package.json` (a transport's `proto:gen`). */
  readonly extraScripts: Readonly<Record<string, string>>;
  /** npm `devDependencies` merged into a generated `package.json` (the proto toolchain). */
  readonly extraDevDependencies: Readonly<Record<string, string>>;
  /**
   * Framework packages the project declares without the config importing them —
   * what a workspace member's transport module imports (`@setu-ts/grpc-plugin`
   * for a gRPC member).
   */
  readonly extraFrameworkPackages: readonly string[];
  readonly appFactory?: AppFactoryWiring | undefined;
  readonly appFactoryContext: Omit<AppFactoryRenderContext, 'runtime'>;
  /** Routes the template's own source serves, for the README. */
  readonly routes: readonly ServedRoute[];
  readonly manifest?: TemplateManifest | undefined;
}

/**
 * Fills in a host's optional members and applies its runtime swap.
 *
 * Showcase files and explicit host contributions stay separate from seams.
 * Seam files, imports and plugin arguments are derived only after the swap
 * removes incompatible plugins.
 *
 * @param host - The selected template, or the no-template host
 * @returns The host with every member present
 */
export function resolveHost(host: TemplateHost, runtime: TargetRuntime): ResolvedHost {
  const swap = host.runtimeSwaps?.[runtime];
  const seams = (host.seams ?? []).filter(
    (s) => s.requiresPlugin === undefined || !swap?.removePackages.includes(s.requiresPlugin),
  );
  const swapped = swap === undefined ? host.plugins : applyRuntimeSwap(host.plugins, swap);
  // A project starts flat: `setu g module` writes `src/modules/` and switches
  // the config's registration lines when the first module is generated.
  const setupCalls = [...(host.setupCalls ?? []), ...seamSetupCalls(seams)];
  // Workers receive configuration exclusively through their request bindings.
  // Leaving an env-file path in the manifest would make ConfigPlugin require a
  // filesystem that the Workers runtime deliberately does not provide. Nor can
  // a Worker self-host Swagger UI (no filesystem; its swap selects the CDN), so
  // the asset package is dropped rather than installed and never loaded.
  const manifest =
    runtime === 'cloudflare-workers' && host.manifest !== undefined
      ? withoutWorkersFilesystemNeeds(host.manifest)
      : host.manifest;

  return withLogger(
    {
      plugins: withPluginOptionSeams(swapped, seams),
      workerExports: swap?.workerExports ?? [],
      entryReExports: swap?.entryReExports ?? [],
      wranglerToml: swap?.wranglerToml ?? '',
      middleware: host.middleware,
      localImports: [...(host.localImports ?? []), ...seamLocalImports(seams)],
      packageImports: host.packageImports ?? [],
      files: [
        ...(host.filesForRuntime?.(runtime) ?? host.files ?? []),
        ...seamFiles(seams, host.seamArtifacts ?? {}),
        ...(swap?.files ?? []),
      ],
      pluginSpreads: [...(host.pluginSpreads ?? []), ...seamPluginSpreads(seams)],
      setupCalls,
      extraTasks: { ...host.extraTasks },
      extraImports: {},
      extraDependencies: {},
      extraScripts: {},
      extraDevDependencies: {},
      extraFrameworkPackages: [],
      appFactory: host.appFactory,
      routes: host.routes ?? [],
      appFactoryContext: {
        ...(manifest?.envFilePath === undefined ? {} : { envFilePath: manifest.envFilePath }),
        ...host.appFactoryContext,
        ...swap?.appFactoryContext,
      },
      manifest,
    },
    defaultLogger(runtime),
  );
}

/**
 * Renders the gitignored dotenv file a generated project starts with.
 *
 * Each declared variable is written with its development value, so a template
 * whose own source calls `config.getOrThrow(...)` boots immediately after
 * `setu new`. Generated secret variables receive fresh random values in this
 * ignored file; the tracked example contains empty values.
 *
 * @param variables - The variables this template's generated source reads
 * @param secret - Generates each development secret
 * @param file - The local configuration file being rendered
 * @returns The dotenv file contents
 */
function envFileContents(
  variables: readonly EnvVariable[],
  secret: () => string,
  file: string,
): string {
  // M131a X88-2: the local start scripts read this file into the environment
  // before the process starts, so a value set here wins over a default.
  const header =
    '# Local configuration. This file is ignored by Git.\n' +
    (file === '.dev.vars'
      ? "# wrangler dev reads this file into the Worker's env.\n" +
        '# A deployed Worker reads secrets set with wrangler secret put instead.\n'
      : '# The local start scripts read it into the environment before the process starts.\n');
  if (variables.length === 0) return header;
  const placeholders =
    file === '.dev.vars'
      ? '# The values below are for local development and stay local; generated secrets are random. A deployed Worker\n# takes secrets from wrangler secret put and plain values from [vars] in wrangler.toml.\n'
      : '# The values below are for local development; generated secrets are random. Set real values before deploying.\n';
  return `${header}${placeholders}${variables
    .map(
      (variable) =>
        `\n# ${variable.description}\n${variable.name}=${variable.generated === 'secret' ? secret() : variable.develop}`,
    )
    .join('\n')}\n`;
}

/**
 * Renders the tracked dotenv example.
 *
 * It names every variable with an EMPTY value: this file is committed, so a
 * development placeholder here would be a value someone deploys by accident.
 *
 * @param envFilePath - The path this example is copied to
 * @param variables - The variables this template's generated source reads
 * @returns The example file contents
 */
function envExampleContents(envFilePath: string, variables: readonly EnvVariable[]): string {
  const header =
    `# Copy this file to \`${envFilePath}\` and fill in local values.\n` +
    `# \`${envFilePath}\` is ignored by Git; this example is committed.\n`;
  if (variables.length === 0) return header;
  return `${header}${variables
    .map((variable) => `\n# ${variable.description}\n${variable.name}=`)
    .join('')}\n`;
}

/**
 * Removes the filesystem-only parts of a manifest for a Workers project: the
 * dotenv path, and the self-hosted Swagger asset package.
 *
 * @param manifest - The template manifest
 * @returns The manifest without them
 */
function withoutWorkersFilesystemNeeds(manifest: TemplateManifest): TemplateManifest {
  const { envFilePath: _envFilePath, npmDependencies, envVariables, ...rest } = manifest;
  // Cloudflare is the only proxy in front of a Worker, and its header is read directly.
  const variables = envVariables?.filter(
    ({ name }) => name !== 'TRUSTED_PROXIES' && name !== 'TRUST_FORWARDED_HOST',
  );
  const without = variables === undefined ? rest : { ...rest, envVariables: variables };
  if (npmDependencies === undefined) return without;
  const { [SWAGGER_ASSET_PACKAGE]: _assets, ...kept } = npmDependencies;
  return Object.keys(kept).length === 0 ? without : { ...without, npmDependencies: kept };
}

/** The package `OpenApiPlugin` self-hosts Swagger UI from. */
const SWAGGER_ASSET_PACKAGE = 'swagger-ui-dist';

/**
 * Opts a generated npm project out of Scarf, the install-time analytics hook
 * `swagger-ui-dist` depends on: under npm its `postinstall` reports platform,
 * Node version and dependency data unless the ROOT package.json disables it.
 *
 * @param dependencies - The dependencies the manifest declares
 * @returns The `scarfSettings` member to spread, or nothing
 */
function scarfOptOut(dependencies: Readonly<Record<string, string>>): Record<string, unknown> {
  return Object.hasOwn(dependencies, SWAGGER_ASSET_PACKAGE)
    ? { scarfSettings: { enabled: false } }
    : {};
}

/**
 * Replaces the dotenv path for a host that registers ConfigPlugin.
 *
 * @returns The adjusted host, or undefined when its composition has no config arm.
 */
export function withEnvFile(host: ResolvedHost, envFilePath: string): ResolvedHost | undefined {
  if (host.manifest?.envFilePath === undefined) return undefined;
  return {
    ...host,
    manifest: { ...host.manifest, envFilePath },
    appFactoryContext: { ...host.appFactoryContext, envFilePath },
  };
}

/**
 * Replaces the packages a runtime cannot serve with the ones it can.
 *
 * @param plugins - The template's plugin list
 * @param swap - What this runtime replaces
 * @returns The plugin list for this runtime
 * @throws {Error} When `removePackages` names a package the template does not
 * register — a defect in this repository's own template data, not something a
 * user can reach, and silently dropping it would leave a swap that no longer
 * removes what its author believed it did
 */
function applyRuntimeSwap(plugins: readonly Wiring[], swap: RuntimeSwap): readonly Wiring[] {
  const present = new Set(plugins.map((wiring) => wiring.pkg));
  const absent = swap.removePackages.filter((pkg) => !present.has(pkg));
  if (absent.length > 0) {
    throw new Error(
      `Runtime swap removes ${absent.join(', ')}, which this template does not register.`,
    );
  }

  const removed = new Set(swap.removePackages);
  return [...plugins.filter((wiring) => !removed.has(wiring.pkg)), ...swap.addPlugins];
}

/** Picks the entry module that starts the application for this runtime. */
function entryModule(runtime: TargetRuntime): string {
  return runtime === 'cloudflare-workers' ? 'src/index.ts' : 'main.ts';
}

/**
 * The host with the project's name as the title of its API document.
 *
 * @param host - The resolved template host
 * @param title - The project's name
 * @returns The host whose OpenAPI registration, or starter option, carries it
 */
function withApiTitle(host: ResolvedHost, title: string): ResolvedHost {
  return {
    ...host,
    appFactoryContext: { ...host.appFactoryContext, apiTitle: title },
    plugins: host.plugins.map((wiring) => {
      if (wiring.pkg !== 'openapi-plugin') return wiring;
      const own = (wiring.args ?? '{}').replace(/^\{\s*|,?\s*\}$/g, '');
      const args = `{ title: '${title}'${own === '' ? '' : `, ${own}`} }`;
      // Six columns: where the configuration places a plugin list entry.
      const call = renderPluginCall(wiring.symbol, args, 6);
      return { ...wiring, args: call.slice(wiring.symbol.length + 1, -1) };
    }),
  };
}

/**
 * Renders the project's `setu.config.ts` — the single place its plugin list
 * lives.
 *
 * The factory deliberately does NOT start the application: the entry module owns that,
 * and `setu` imports this module to discover plugin-contributed commands, so
 * importing it must never bind a socket.
 *
 * @param runtime - The selected runtime target
 * @param host - The resolved template host
 * @returns The `setu.config.ts` contents
 */
function configModule(runtime: TargetRuntime, host: ResolvedHost): string {
  const {
    plugins,
    middleware,
    localImports,
    packageImports,
    appFactory,
    pluginSpreads,
    setupCalls,
  } = host;
  const pluginArgs = (wiring: Wiring): string =>
    wiring.pkg !== 'config-plugin'
      ? (wiring.args ?? '')
      : runtime === 'cloudflare-workers'
        ? ''
        : host.manifest?.envFilePath === undefined
          ? (wiring.args ?? '')
          : renderConfigOptions(host.manifest.envFilePath);
  const sourceInstalled = new Set(plugins.map((plugin) => plugin.pkg));
  const sourceNames = {
    project: 'app',
    authorization: plugins.some(
      (plugin) => plugin.pkg === 'auth-plugin' && /\brbac\s*:/.test(plugin.args ?? ''),
    ),
    customBackplane: plugins.some(
      (plugin) =>
        plugin.pkg === 'realtime-backplane-plugin' &&
        /transport:\s*'custom'/.test(plugin.args ?? ''),
    ),
  };
  const hasSources =
    host.devtoolPort !== undefined &&
    plugins.some(
      (plugin) =>
        withSourceArgs(plugin.pkg, pluginArgs(plugin), sourceInstalled, sourceNames) !==
        pluginArgs(plugin),
    );
  // `common` is always imported for IPlugin, so a template naming more
  // symbols from it merges into that one statement rather than emitting a
  // second import of the same module.
  const extraCommonSymbols = packageImports
    .filter((p) => p.pkg === 'common')
    .flatMap((p) => p.symbols ?? []);
  // Merge template-specific common symbols into the one statement.
  const commonImport =
    extraCommonSymbols.length === 0
      ? `import type { IPlugin } from '@setu-ts/common';`
      : renderImport([...extraCommonSymbols, 'type IPlugin'], '@setu-ts/common');

  const imports = [
    ...(!hasSources ? [] : ["import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';"]),
    // A starter factory returns the application, so `createApplication` is not
    // imported on that path — but the factory's devtool parameter names
    // `KernelDiagnosticsOptions` on EVERY target, so every config module still
    // imports the kernel, as a type.
    ...(appFactory === undefined
      ? [
          renderImport(
            ['createApplication', 'type IKernelApplication', 'type KernelDiagnosticsOptions'],
            '@setu-ts/kernel',
          ),
        ]
      : [
          renderImport([appFactory.symbol], `@setu-ts/${appFactory.pkg}`),
          renderImport(
            ['type IKernelApplication', 'type KernelDiagnosticsOptions'],
            '@setu-ts/kernel',
          ),
        ]),
    commonImport,
    ...plugins.map((p) => renderImport([p.symbol], `@setu-ts/${p.pkg}`)),
    ...middleware.map((m) => renderImport([m.symbol], `@setu-ts/${m.pkg}`)),
    ...packageImports
      .filter((p) => p.pkg !== 'common' && p.symbols !== undefined && p.symbols.length > 0)
      .map((p) => renderImport(p.symbols ?? [], `@setu-ts/${p.pkg}`)),
    // Project-local last, so the generated file reads package imports first.
    ...localImports.map((l) => renderImport(l.symbols, l.from)),
  ].join('\n');

  const middlewareLines =
    middleware.length === 0
      ? ''
      : `\n${middleware
          .map(
            (m) =>
              `  app.middleware.add(${m.symbol}(${m.args ?? ''})${renderAddOptions(m.addOptions)});`,
          )
          .join('\n')}\n`;

  // Placed after the middleware block and before the hello-world route: the app must
  // exist, and a generated route should be registered before the template's own `/`
  // handler so route precedence reads top-to-bottom in the emitted file. Pipeline
  // position is NOT affected by where a middleware is added — the kernel orders by
  // priority — which is why the generated middleware loop passes one explicitly.
  const setupLines =
    setupCalls.length === 0 ? '' : `\n${setupCalls.map((line) => `  ${line}`).join('\n')}\n`;

  if (appFactory !== undefined) {
    // No hello-world route here: this application's routes come from its own
    // route module, and an exact '/' handler would take precedence over the
    // SSR catch-all and shadow the app's index route.
    // A workspace transport may append a direct plugin such as GrpcPlugin()
    // to a starter-composed host. The starter still owns its curated set; these
    // additions are registered before createApp() returns, so the kernel can
    // resolve their declared dependencies at start() in the usual way.
    const factoryPluginLines =
      plugins.length === 0
        ? ''
        : `\n${plugins.map((p) => `  app.register(${p.symbol}(${pluginArgs(p)}));`).join('\n')}\n`;
    const parameter = appFactory.parameter;
    const parameterName =
      parameter === undefined
        ? ''
        : parameter.readOn.includes(runtime)
          ? parameter.name
          : `_${parameter.name}`;
    const factoryParameterDoc =
      parameter === undefined ? '' : `\n * @param ${parameterName} - ${parameter.doc}`;
    const factoryParameterLine =
      parameter === undefined ? '' : `\n  ${parameterName}?: ${parameter.type},`;
    // The starter's runtime arm forwards the platform sink to RuntimePlugin.
    const onWorkers = runtime === 'cloudflare-workers';
    const workersWaitUntilLine = onWorkers
      ? `\n  waitUntil?: (promise: Promise<unknown>) => void,`
      : '';
    return `${imports}

/**
 * Builds the application.
 *
 * \`setu\` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — \`${entryModule(runtime)}\` owns that.
 *
 * @param env - The discovery environment \`setu commands\` passes positionally
 * on every target; the starter reads configuration itself, so this is
 * forwarded through unchanged.${
   onWorkers
     ? `\n * @param waitUntil - The platform's post-response sink, from \`src/index.ts\`.`
     : ''
 }
 * @param _devtool - Accepted for one signature on every target. The starter
 * owns its construction, so a devtool composition cannot be honored here —
 * the CLI refuses the devtool opt-in on this template by name.${factoryParameterDoc}
 * @returns The configured, unstarted application
 */
export async function ${CONFIG_EXPORT}(
  ${onWorkers ? 'env: Readonly<Record<string, unknown>> = {}' : 'env?: Readonly<Record<string, unknown>>'},${workersWaitUntilLine}
  _${DEVTOOL_PARAMETER}${factoryParameterLine}
): Promise<IKernelApplication> {
  const app = await ${appFactory.symbol}(${
    appFactory.args?.({
      runtime,
      ...host.appFactoryContext,
      ...(onWorkers ? { runtimeOptions: '{ env, ...(waitUntil ? { waitUntil } : {}) }' } : {}),
    }) ?? ''
  });
${factoryPluginLines}${middlewareLines}${setupLines}
  return app;
}
`;
  }

  // On Workers a plugin that reads the environment must be handed it: there is
  // no ambient environment on the edge, so `env` arrives as an argument of the
  // `fetch` handler and is threaded through the factory.
  const onWorkers = runtime === 'cloudflare-workers';
  const pluginList = [
    ...plugins.map((p) =>
      onWorkers || host.devtoolPort === undefined
        ? `      ${p.symbol}(${onWorkers ? (p.workersArgs ?? pluginArgs(p)) : pluginArgs(p)}),`
        : // The devtool wiring re-lays the call through the one renderer the
          // `devtool enable` splice uses, at the list's own indentation: the
          // wrapped spread of a broker's options overflows the width the
          // project formats at, and the raw interpolation writes it in a form
          // `deno fmt` rewrites. A call whose wrapped form fits comes out
          // byte-identical to the raw one.
          `      ${renderPluginCall(
            p.symbol,
            withSourceArgs(p.pkg, pluginArgs(p), sourceInstalled, sourceNames),
            6,
          )},`,
    ),
    ...pluginSpreads.map((spread) => `      ${spread},`),
    // The devtool composition lands LAST: the kernel resolves plugins by
    // declared dependencies, so position is presentation, and the production
    // set above reads untouched. Workers never reads the parameter, so the
    // spread is not emitted there.
    ...(onWorkers ? [] : ['      ...(devtool?.plugins ?? []),']),
  ].join('\n');

  // M113d §3.8: on Workers the parameter is ALWAYS declared, and every
  // template's Workers plugin list carries the runtime wiring whose spread
  // reads it — `RuntimePlugin({ env, ...(waitUntil ? { waitUntil } : {}) … })`
  // — so the parameter is never underscore-prefixed: the factory always has
  // post-response work to hand the sink to. One parameter per
  // line, which is what `deno fmt` produces for a signature past the emitted
  // line width — a generated project has to pass its OWN `deno fmt --check`
  // (M63/D6).
  const factoryParam = !onWorkers
    ? `\n  _env?: Readonly<Record<string, unknown>>,\n  ${DEVTOOL_PARAMETER}\n`
    : '\n  env: Readonly<Record<string, unknown>> = {},' +
      '\n  waitUntil?: (promise: Promise<unknown>) => void,' +
      `\n  _${DEVTOOL_PARAMETER}\n`;
  // The kernel-diagnostics option is gated on the SAME condition as the plugin
  // spread above: on Workers the parameter is rendered `_devtool`, so emitting
  // a reference to `devtool` there produced a `setu.config.ts` that failed its
  // own `deno check` with TS2552 and threw a ReferenceError at boot. The two
  // halves of one composition must read one flag.
  const devtoolDiagnostics = onWorkers
    ? ''
    : `
    // Kernel diagnostics reach the CONSTRUCTOR only — the collector is built
    // there — so the devtool option threads through this object rather than
    // being registered onto a finished application.
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),`;
  const devtoolDoc = onWorkers
    ? `\n * @param _devtool - Accepted for one signature on every target; the diagnostics listener` +
      `\n * runs only on Deno and Node, so Workers never supplies it and nothing here reads it.`
    : `\n * @param devtool - The development-only composition — the diagnostics plugin and` +
      `\n * the kernel diagnostics option — supplied only by a development entry` +
      `\n * (\`main.dev.ts\`, written by \`--devtool\` or \`setu devtool enable\`); \`main.ts\`` +
      `\n * never passes it. The SECOND` +
      `\n * parameter deliberately: \`setu commands\` passes its inert discovery env as the` +
      `\n * FIRST argument on every target, which the unused \`_env\` above absorbs.`;
  const envDoc = onWorkers
    ? `\n * @param env - The Worker's bindings and variables, from the \`fetch\` handler` +
      `\n * @param waitUntil - The platform's post-response sink, from \`src/index.ts\`.` +
      `\n * Only the Worker ENTRY can import it: \`setu\` loads this module on Node through tsx,` +
      `\n * which cannot resolve \`cloudflare:workers\` at all.${devtoolDoc}`
    : `\n * @param _env - The discovery environment \`setu commands\` passes positionally on` +
      `\n * every target; accepted and unused, because a socket project reads configuration` +
      `\n * from the process environment.${devtoolDoc}`;

  return `${imports}

/**
 * Builds the application.
 *
 * \`setu\` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server — \`${entryModule(runtime)}\` owns that.
 *${envDoc}
 * @returns The configured, unstarted application
 */
export function ${CONFIG_EXPORT}(${factoryParam}): IKernelApplication {
${
  !hasSources
    ? ''
    : '  const sources: Partial<typeof DEVTOOL_SOURCES> = devtool === undefined ? {} : DEVTOOL_SOURCES;\n'
}\
  const app = createApplication({
    plugins: [
${pluginList}
    ],${devtoolDiagnostics}
  });
${middlewareLines}${setupLines}
  app.router.get('/', (ctx) => ctx.response.json({ message: 'Hello, World!' }));

  return app;
}
`;
}

/**
 * The application entry shared by the Deno, Node, and Bun targets.
 *
 * All three bind a socket through `app.start({ port })`, which delegates to the
 * runtime's Hono serve adapter (M23). The plugin list lives in
 * {@linkcode configModule}, not here.
 *
 * @param runtime - The selected socket runtime
 * @param port - Where the bound port comes from, when it is not the literal
 * default. A workspace member imports it, so the port it binds and the port its
 * siblings dial are one datum rather than two that can drift.
 * @returns The `main.ts` contents
 */
function serveEntry(runtime: TargetRuntime, port?: EntryPort, serverBuild = false): string {
  const portImport = port === undefined ? '' : `import { ${port.symbol} } from '${port.from}';\n`;
  // A workspace member binds the port the CLI allocated it, imported from the
  // generated discovery module so the port it binds and the port its siblings
  // dial stay ONE datum (M62). A standalone project has no such map and used to
  // carry the literal `3000`, so the port could not be set without editing the
  // source (X4-10). It now reads `PORT` from the PROCESS environment, through
  // `IRuntimeServices`, so the entry stays portable across all three socket
  // runtimes.
  //
  // Deliberately not the emitted `.env`: `ConfigPlugin({ envFilePath })` loads
  // that into its own store, and this expression is evaluated before any plugin
  // registers — so a `PORT=` line there would be read by `config.get('PORT')`
  // and not by this.
  const portExpression =
    port === undefined ? `Number(${runtimeEnvRead('PORT', '3000')})` : port.symbol;
  const shutdown = shutdownBlock(runtime, true)
    .trimEnd()
    .replaceAll(/^(?=.)/gm, '  ');

  return `${serverBuild ? "import * as serverBuild from './build/server/index.js';\n" : ''}import { ${CONFIG_EXPORT} } from './${CONFIG_MODULE}';
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { CAPABILITIES, describeError } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
${portImport}
// Built before the application, because the port is needed at start() and
// plugins do not register until then. Safe to hold alongside the application's
// own instance: runtime services are a stateless facade over platform globals.
const runtime = createRuntimeServices();

${runtime === 'node' ? NODE_FLUSH_BLOCK : ''}// Report startup failures without dumping error properties that may carry secrets.
async function boot() {
  const app = await ${CONFIG_EXPORT}(${serverBuild ? 'undefined, undefined, { serverBuild }' : ''});${shutdown}
  await app.start({ port: ${portExpression}, drainTimeoutMs: 10_000 });${
    runtime === 'deno'
      ? ''
      : `
  console.log(\`Listening on http://localhost:\${${portExpression}}/\`);`
  }
}

const startup = boot().catch(${runtime === 'node' ? 'async ' : ''}(error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(\`Startup failed: \${describeError(error)}\`);
${runtime === 'node' ? flushWaitLine(2) : ''}  return runtime.exit(1);
});
await startup;
`;
}

/**
 * The graceful-shutdown listener the generated entry installs.
 *
 * **Measured, not precautionary.** A scaffolded project without this dies from
 * the signal itself: `docker stop` (and every Kubernetes pod eviction) sends
 * `SIGTERM`, and the default action for it terminates the process immediately —
 * a project generated before this exited with **code 143 after 1 ms**, so
 * `app.stop()` never ran. Everything that makes a rolling deploy safe is in that
 * call: the in-flight drain, `onStopping` (where a service deregisters from
 * discovery), and `onClose` (where the database and broker disconnect).
 * `terminationGracePeriodSeconds` and `stop_grace_period` are decorative
 * without it.
 *
 * The socket entry sets `StartOptions.drainTimeoutMs` to 10 000 ms. The generated
 * grace period is 45 s: 5 s pre-stop, then queue 10 s, messaging 5 s, scheduler
 * 5 s, HTTP 10 s, and 10 s for the shutdown and close hooks (on Node, up to 2 s of
 * it for `flushOutput`).
 *
 * @param runtime - The selected runtime target
 * @param duringStartup - Install before start, when the logger may still be absent.
 * The devtool's `main.dev.ts` renders the same before-start loop; the
 * after-start form remains only in the historical entry ownership checks.
 * @returns The shutdown listener, empty on Cloudflare Workers
 */
export function shutdownBlock(runtime: TargetRuntime, duringStartup = false): string {
  // Workers never reaches here (it renders a `fetch` export, not a socket
  // entry), and has no process to signal: an isolate is evicted, not stopped.
  if (runtime === 'cloudflare-workers') return '';

  // ONE body for Deno, Node and Bun — byte-identical. Before M70h this
  // rendered two different bodies reaching for `Deno.addSignalListener` /
  // `Deno.exit` / `Deno.build.os` and `process.on` / `process.exit`, which put
  // runtime APIs in application code (AI_GUIDELINES §4.2) and meant moving a
  // project between runtimes required rewriting its entry point by hand.
  //
  // All four touches now go through capabilities that already exist:
  //   - the signal listener  → `IRuntimeServices.onSignal` (M70h)
  //   - the OS guard         → gone; the Deno adapter omits `onSignal` on
  //                            Windows, where `addSignalListener` throws
  //   - `Deno.exit`/`process.exit` → `IRuntimeServices.exit`
  //   - `console.error`      → the resolved `ILogger`
  //
  // `onSignal` is called optionally because it is genuinely absent on Windows
  // and on Workers; `?.` is the honest read, not defensive noise.
  //
  // One deliberate exception: the Node render awaits `flushOutput` before each
  // exit and ignores a second signal while it waits (entry-flush.ts).
  // The Deno and Bun renders stay byte-identical to what they have always been.
  if (duringStartup) {
    return `

// Install before start() so a signal can cancel startup.
${runtime === 'node' ? stopRequestedLine(0) : ''}for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  runtime.onSignal?.(signal, () => {
${runtime === 'node' ? firstSignalLines(4) : ''}    const logger = app.services.has(CAPABILITIES.LOGGER)
      ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
      : undefined;
    const stopping = app.stop();
    void stopping
      .then(async () => {
        // Let the startup catch report cancellation before exiting.
        await startup;
${runtime === 'node' ? flushWaitLine(8) : ''}        runtime.exit(0);
      })
      .catch(${runtime === 'node' ? 'async ' : ''}(error: unknown) => {
        if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
        else console.error(\`Graceful shutdown failed: \${describeError(error)}\`);
${runtime === 'node' ? flushWaitLine(8) : ''}        runtime.exit(1);
      });
  });
}
`;
  }

  return `
// Graceful shutdown. Without this the process dies from the signal itself and
// \`app.stop()\` never runs, so in-flight requests are cut, the service never
// deregisters from discovery, and no database or broker disconnects.
//
// Portable across every runtime: no \`Deno\`, no \`process\`, no OS check. On
// Windows \`onSignal\` is absent and this registers nothing, which is correct —
// Windows has no SIGTERM to catch.
//
// The logger is resolved only if one is registered: a project scaffolded
// without LoggerPlugin still shuts down cleanly; failures fall back to stderr.
const logger = app.services.has(CAPABILITIES.LOGGER)
  ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
  : undefined;

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  runtime.onSignal?.(signal, () => {
    // The .catch is not optional: a rejecting onShutdown hook makes stop()
    // reject, and an unhandled rejection replaces the reason with a trace.
    void app.stop()
      .then(() => runtime.exit(0))
      .catch((error: unknown) => {
        if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
        else console.error(\`Graceful shutdown failed: \${describeError(error)}\`);
        runtime.exit(1);
      });
  });
}
`;
}

/**
 * The Cloudflare Workers entry: a `fetch` export, never a `listen`.
 *
 * Startup is deferred to the first request and memoized, rather than kicked off
 * at module scope. A module-scope `start()` whose promise is only awaited later
 * leaves a window in which a rejection has no handler attached.
 *
 * @returns The `src/index.ts` contents
 */
/**
 * Renders the value imports one worker export's routes need.
 *
 * Grouped by package and deduplicated: two routes from one package must not emit
 * the same import twice, which would not compile.
 *
 * @param routes - The export's routes
 * @returns One import line per contributing package
 */
function renderRouteImports(routes: readonly WorkerExportRoute[]): string {
  const byPackage = new Map<string, Set<string>>();
  for (const route of routes) {
    const symbols = byPackage.get(route.pkg) ?? new Set<string>();
    symbols.add(route.symbol);
    byPackage.set(route.pkg, symbols);
  }
  return [...byPackage]
    .map(([pkg, symbols]) => `import { ${[...symbols].sort().join(', ')} } from '@setu-ts/${pkg}';`)
    .join('\n');
}

/**
 * Renders the body that dispatches one delivered payload to its handler.
 *
 * A single route needs no branch. Several need one on `payload.queue`, because
 * Cloudflare invokes ONE `queue` export for every queue a Worker consumes: a
 * Worker that fed both queues to one handler would hand the messaging broker
 * its job batches, which it cannot read and therefore retries until the queue
 * dead-letters them.
 *
 * An unlisted queue throws rather than falling through to the first route, so a
 * queue added to `wrangler.toml` without a handler fails loudly instead of
 * having its work quietly discarded.
 *
 * @param entry - The worker export to render
 * @returns The indented statement block
 */
function renderRoutes(entry: WorkerExport): string {
  const only = entry.routes[0];
  if (entry.routes.length === 1 && only !== undefined) {
    return `    await ${only.symbol}(app)(payload);`;
  }

  const cases = entry.routes
    .map(
      (route) =>
        `      case '${route.queueName}':\n` +
        `        return await ${route.symbol}(app)(payload);`,
    )
    .join('\n');

  return `    // Cloudflare invokes ONE '${entry.name}' export for every queue this Worker
    // consumes, distinguished only by the queue NAME from wrangler.toml.
    switch (payload.queue) {
${cases}
      default:
        throw new Error(\`No handler is registered for queue '\${payload.queue}'.\`);
    }`;
}

/** Renders the Worker entry and its shared application cache. */
function workersEntry(
  workerExports: readonly WorkerExport[],
  entryReExports: readonly string[],
  ssr?: { readonly importLine: string; readonly argument: string },
): string {
  // `env` is threaded in on BOTH paths. On Workers the environment is not
  // process-wide — bindings and variables arrive as the `env` argument below —
  // so a factory-composed app would otherwise resolve its configuration from
  // nothing, and a plugin-list app would register a RuntimePlugin whose
  // `runtime.env` is empty. A failed boot is NOT permanent: only a
  // SUCCESSFUL boot is memoised, so a transient failure is retried on the next
  // request instead of being cached for the isolate's life.
  // THE import lives here and nowhere else. `setu commands` loads
  // `setu.config.ts` on Node through tsx to discover plugin-contributed verbs, and Node
  // cannot resolve `cloudflare:workers` at all — putting it there, which is what
  // the plugin README's only usage example shows, breaks the CLI outright with
  // `Unsupported scheme "cloudflare"`. This entry module is never loaded by
  // `setu`, so it is the one place the specifier is safe.
  // M113d §3.8: the sink is imported and passed on EVERY Workers project —
  // the generated factory always declares `waitUntil` and passes it
  // positionally, so a plugin that gains post-response work later needs no
  // entry edit.
  const waitUntilImport = "import { waitUntil } from 'cloudflare:workers';\n";
  // M113d §3.10: a starter-composed host reads its `ssr` argument on Workers
  // too, so the entry statically imports the compiled server build and passes
  // it — the module arm, the only form a bundled Worker can supply.
  const ssrImport = ssr === undefined ? '' : `${ssr.importLine}\n`;
  const bootSignature =
    'async function boot(env: Record<string, unknown>): Promise<IKernelApplication> {';
  const bootCall =
    ssr === undefined
      ? `${CONFIG_EXPORT}(env, waitUntil)`
      : `${CONFIG_EXPORT}(env, waitUntil, undefined, ${ssr.argument})`;
  const fetchSignature =
    'async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {';

  // The application cache every export shares. It answers three platform facts
  // and one earlier defect:
  // - A FAILED boot is never cached. `??= boot(env)` cached the raw promise, so
  //   ONE failed boot — a mistyped binding, a broker briefly down at cold start
  //   — was permanent for the isolate's life.
  // - Bindings can change without a new isolate. Cloudflare may keep an
  //   isolate running across a bindings-only deploy, so an application built
  //   from one `env` would keep its bindings forever. Apps are keyed by the
  //   `env` OBJECT: measured on workerd, `fetch` and `queue` receive the same
  //   object on every request while bindings are unchanged, so the steady
  //   state is one lookup.
  // - Requests route to versions independently during a gradual deployment,
  //   so one isolate may see two `env` objects alternately. Two apps are kept,
  //   so alternation reuses both instead of rebuilding and stopping each in
  //   turn. A third evicts the least recently used.
  // - Stopping an app cuts off work still using it. The kernel drains
  //   in-flight HTTP requests, but a queue batch is not one, so each app counts
  //   the requests and batches holding it and is stopped only at zero.
  // Retirement runs only once the app now being used has STARTED: a working
  // app is never given up for one that may yet fail. An app no request has
  // used for RETIRE_AFTER_USES requests is retired too, which reclaims the old
  // version once a rollout completes. Uses are counted rather than timed
  // because timers cannot be relied on between Worker invocations.
  // `acquire` is synchronous on purpose: an `async` function with no await
  // fails the generated project's own `deno lint` (require-await).
  const cacheBlock = `/** One application, built from one \`env\`, and the work currently using it. */
interface BootedApp {
  readonly app: Promise<IKernelApplication>;
  started: boolean;
  /** Requests and queue batches holding this app; it is stopped only at zero. */
  active: number;
  /** The value of \`uses\` when this app was last acquired. */
  lastUse: number;
  retired: boolean;
}

/**
 * Two apps cover a gradual deployment, where requests for two versions of the
 * Worker can alternate in one isolate.
 */
const MAX_APPS = 2;
/** An app unused for this many requests belongs to a rollout that finished. */
const RETIRE_AFTER_USES = 100;

// Keyed by the \`env\` OBJECT, least recently used first. A bindings-only
// deploy can keep this isolate running and hand later requests a new \`env\`;
// while bindings are unchanged, every request receives the same object.
const apps = new Map<Record<string, unknown>, BootedApp>();
let uses = 0;

/**
 * Builds and starts the application for one \`env\`.
 *
 * Workers have no socket to bind, so start() takes no port: it registers the
 * plugins and the platform drives the app through fetch().
 */
${bootSignature}
  const app = await ${bootCall};
  await app.start();
  return app;
}

/**
 * Returns the application for \`env\`, building it on first use. Every call
 * must be paired with \`release\`, in a \`finally\`.
 */
function acquire(env: Record<string, unknown>): BootedApp {
  let entry = apps.get(env);
  if (entry === undefined) {
    const created: BootedApp = {
      app: boot(env),
      started: false,
      active: 0,
      lastUse: 0,
      retired: false,
    };
    // The startup may outlive the request that began it.
    waitUntil(created.app.catch(() => undefined));
    created.app.then(
      () => {
        created.started = true;
        retireStale(created);
      },
      () => {
        // A failed boot is forgotten, so the next request retries it.
        if (apps.get(env) === created) apps.delete(env);
      },
    );
    entry = created;
  } else {
    apps.delete(env);
  }
  // Re-inserting keeps the Map ordered least recently used first.
  apps.set(env, entry);
  entry.active++;
  entry.lastUse = ++uses;
  if (entry.started) retireStale(entry);
  return entry;
}

/** Ends one request's or batch's hold on its application. */
function release(entry: BootedApp): void {
  entry.active--;
  if (entry.retired && entry.active === 0) stopQuietly(entry);
}

/**
 * Runs work with the application for this environment and releases it when the work ends.
 * Use this to add a \`queue\` or \`scheduled\` export beside \`fetch\` by hand.
 *
 * @param env - The platform bindings for this invocation
 * @param use - The handler using the started application
 * @returns The handler result
 */
async function withApplication<T>(
  env: Record<string, unknown>,
  use: (app: IKernelApplication) => Promise<T>,
): Promise<T> {
  const booted = acquire(env);
  try {
    const app = await booted.app.catch((error: unknown) => {
      // This request could not wait for the startup: the next one starts again.
      if (apps.get(env) === booted) apps.delete(env);
      throw error;
    });
    return await use(app);
  } finally {
    release(booted);
  }
}

/** Retires apps beyond the cap, and apps no request has used for a while. */
function retireStale(current: BootedApp): void {
  for (const [env, entry] of apps) {
    if (entry === current) continue;
    if (apps.size > MAX_APPS || uses - entry.lastUse >= RETIRE_AFTER_USES) {
      apps.delete(env);
      entry.retired = true;
      if (entry.active === 0) stopQuietly(entry);
    }
  }
}

/** Stops a retired app; its failure must not reach the apps still serving. */
function stopQuietly(entry: BootedApp): void {
  void entry.app.then((app) => app.stop()).catch(() => {});
}`;

  // One import line per contributing package, and one export per contribution.
  // Each acquires from the shared cache, never a private `boot(env)`: two
  // LIVE applications for one `env` would mean two brokers with two dispatch
  // tables, and a subscription registered on one would be invisible to the
  // other.
  const exportImports = workerExports
    .map(
      (entry) =>
        `import type { ${entry.payloadType} } from '@setu-ts/${entry.payloadPkg}';\n` +
        renderRouteImports(entry.routes),
    )
    .join('\n');
  const exportBlock = workerExports
    .map(
      (entry) =>
        `\n  async ${entry.name}(
    payload: ${entry.payloadType},
    env: Record<string, unknown>,
  ): Promise<void> {
    await withApplication(env, async (app) => {
${indent(renderRoutes(entry), '  ')}
    });
  },`,
    )
    .join('');
  const reExportBlock = entryReExports.length === 0 ? '' : `\n${entryReExports.join('\n')}\n`;

  return `import type { IKernelApplication } from '@setu-ts/kernel';
import { ${CONFIG_EXPORT} } from '../${CONFIG_MODULE}';
${waitUntilImport}${ssrImport}${exportImports === '' ? '' : `${exportImports}\n`}
${cacheBlock}

export default {
  ${fetchSignature}
    try {
      return await withApplication(env, async (app) => {
        try {
          return await app.fetch(request);
        } catch (error) {
          // A REQUEST-time failure is a separate case, reported separately.
          // Folding it into the boot catch below logs 'failed to start' for a
          // fault that has nothing to do with startup, and answers 503 — which
          // tells a load balancer to drain the instance — for a single bad
          // request. app.fetch() does throw: the kernel rejects when no HTTP
          // adapter is registered, and an adapter may reject on a malformed
          // request. Catch it here so only a boot failure escapes the callback.
          console.error('setu: request failed', error);
          return new Response('Internal Server Error', { status: 500 });
        }
      });
    } catch (error) {
      // A failed boot must not leak the stack to the client: the
      // body is generic and the real error goes to the platform's logs. 503,
      // because the instance genuinely has no application to serve with.
      console.error('setu: application failed to start', error);
      return new Response('Service Unavailable', { status: 503 });
    }
  },${exportBlock}
};
${reExportBlock}`;
}

/**
 * Prefixes every line of a rendered block. `renderRoutes` emits no blank lines,
 * so no line is left unprefixed.
 *
 * @param block - The rendered lines
 * @param prefix - What to prepend to each line
 * @returns The re-indented block
 */
function indent(block: string, prefix: string): string {
  return block
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

/**
 * Every framework package a generated project depends on.
 *
 * Always includes `kernel` and `common` (the config module imports both) plus
 * one entry per wiring, so the manifest can never omit a package the generated
 * source references.
 *
 * @param host - The resolved template host
 * @returns Bare package names, deduplicated
 */
function frameworkPackages(host: ResolvedHost, runtime: TargetRuntime): readonly string[] {
  // Both are unconditional. `common`: the config module imports IPlugin.
  // `kernel`: the factory returns IKernelApplication and its devtool parameter
  // names KernelDiagnosticsOptions, so every config
  // module imports the package — as `createApplication` on the plugin-list
  // path, as a type on the starter path. Before that parameter existed the
  // starter path referenced nothing from the kernel and `kernel` was
  // conditional; it is not any more.
  const packages = new Set<string>(['common', 'kernel']);
  // Every socket target's `main.ts` imports `createRuntimeServices` to read the
  // port and register its shutdown signals (M70h/B1). It is declared here
  // rather than left to the plugin scan because a starter-composed host
  // (`full-stack`) has an EMPTY plugin list — its RuntimePlugin comes from the
  // starter — so the scan alone would leave `main.ts` importing a package the
  // project never declared. Workers renders a `fetch` export instead and needs
  // no entry of its own.
  if (runtime !== 'cloudflare-workers') {
    packages.add('runtime');
    packages.add('testing');
  }
  if (host.appFactory !== undefined) packages.add(host.appFactory.pkg);
  for (const entry of host.packageImports) packages.add(entry.pkg);
  for (const pkg of host.extraFrameworkPackages) packages.add(pkg);
  // Reads the SAME resolved plugin list the renderer emits, so a project never
  // imports a framework package without declaring it.
  for (const pkg of packagesOf(host.plugins, host.middleware)) packages.add(pkg);
  return [...packages];
}

/**
 * Builds the Deno `imports` map for a generated project.
 *
 * @param host - The resolved template host
 * @returns Framework and template dependency specifiers mapped to npm imports
 */
function frameworkImports(host: ResolvedHost, runtime: TargetRuntime): Record<string, string> {
  const imports: Record<string, string> = {};
  for (const pkg of frameworkPackages(host, runtime)) {
    imports[`@setu-ts/${pkg}`] = frameworkSpecifier(pkg, 'deno');
  }
  for (const [name, range] of Object.entries(host.manifest?.npmDependencies ?? {})) {
    imports[name] = `npm:${name}@${range}`;
  }
  // Merge template aliases, then enforce the exact CLI pin for the check task.
  return { ...imports, ...host.extraImports, ...host.manifest?.denoImports, ...DENO_CLI_IMPORTS };
}

/**
 * Builds the npm `dependencies` map for a generated project.
 *
 * @param host - The resolved template host
 * @returns Package name → caret range
 */
function npmDependencies(host: ResolvedHost, runtime: TargetRuntime): Record<string, string> {
  const deps: Record<string, string> = {};
  for (const pkg of frameworkPackages(host, runtime)) {
    if (DEV_FRAMEWORK_PACKAGES.has(pkg)) continue;
    // The Node devtool planner adds this development-only pin at the command boundary.
    if (runtime === 'node' && host.devtoolPort !== undefined && pkg === 'diagnostics-plugin')
      continue;
    deps[`@setu-ts/${pkg}`] = frameworkSpecifier(pkg, 'npm');
  }
  return { ...deps, ...host.extraDependencies, ...host.manifest?.npmDependencies };
}

/**
 * Framework packages only the generated tests import. On an npm manifest they
 * belong under `devDependencies`, where `setu add testing` also puts them, so a
 * production install does not carry the test harness and a later `add` does not
 * pin it in a second section. Deno's import map has no such split.
 */
const DEV_FRAMEWORK_PACKAGES: ReadonlySet<string> = new Set(['testing']);

/**
 * The framework packages an npm manifest lists under `devDependencies`.
 *
 * @param host - The resolved template host
 * @param runtime - The target runtime
 * @returns Package name → caret range
 */
function npmDevFrameworkDependencies(
  host: ResolvedHost,
  runtime: TargetRuntime,
): Record<string, string> {
  const deps: Record<string, string> = {};
  for (const pkg of frameworkPackages(host, runtime)) {
    if (DEV_FRAMEWORK_PACKAGES.has(pkg)) {
      deps[`@setu-ts/${pkg}`] = frameworkSpecifier(pkg, 'npm');
    }
  }
  return deps;
}

/**
 * The task block a generated Deno manifest carries.
 *
 * A template with a frontend build gets `install` and `build` beside `start`
 * (X5-3: the Deno target once emitted its build command into `package.json`
 * alone, which a Deno project never runs). `start` serves an existing build and
 * does not run `build` itself (M140a §3.11): a production start must not
 * install or build. When no server build exists, the react-router plugin's
 * load error names the `build` task.
 *
 * These are the four pieces `apps/full-stack/deno.json` — described in its own
 * README as "the runnable counterpart to `setu new --template full-stack`" —
 * has carried all along.
 *
 * @param runtime - The selected runtime target
 * @param host - The resolved template host, for its extra tasks
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The `tasks` block, in a fixed order
 */
function denoTasks(
  runtime: TargetRuntime,
  host: ResolvedHost,
  manifest?: TemplateManifest,
  port?: EntryPort,
): Record<string, string> {
  const entry = 'main.ts';
  // Only Deno projects carry deno.json and these tasks; Workers uses npm.
  // M131a X88-2: a local start script loads `.env` into the environment before
  // the process starts (the plugin options are evaluated in createApp(), before
  // any plugin runs, so only the process environment is available there). Deno
  // uses `--env-file`; a missing dotenv warns and continues. The flag is passed
  // when the manifest declares the dotenv. Production images and Compose keep
  // the platform environment and pass no flag (the image CMD runs the entry
  // directly, never `npm start`), so this flag cannot reach a container.
  const denoEnvFile = dotenvFlag(runtime, manifest);
  const testFileFlag = hasTestFile(manifest) ? envTestFlag(runtime) : '';
  const start = `NODE_ENV=production deno run ${denoPermissions(manifest)} ${denoEnvFile}${entry}`;

  // A3: every Deno template emits a `test` task now. `setu generate module`
  // writes a `<name>.test.ts`, and NO template declared a task that runs it — so
  // the generated test sat beside the generated service, unreachable from
  // `deno check main.ts setu.config.ts`, and both stayed broken through a full
  // green run of every gate a developer had.
  //
  // Workers has no Deno test task: its tests run the real Worker on workerd
  // through wrangler under `tsx --test`, so `npm test` is the only command that
  // executes them (V10-23). A `deno test --permit-no-files` task beside it was
  // the defect's visible symptom — a "test" command that ran nothing.
  const test = {
    // Tests never load the project's own dotenv file, only `.env.test`.
    test: `deno test -A ${testFileFlag}--ignore='**/*.e2e.test.ts'`,
    'test:e2e': `deno test -A ${testFileFlag}'**/*.e2e.test.ts'`,
  };
  const development = {
    'start:dev': `deno run --watch ${denoPermissions(manifest)} ${denoEnvFile}main.ts`,
    'start:debug': `deno run ${port?.inspectPort === undefined ? '--inspect' : `--inspect=127.0.0.1:${port.inspectPort}`} ${denoPermissions(manifest)} ${denoEnvFile}main.ts`,
  };

  if (manifest?.npmBuild === undefined) {
    return {
      start,
      ...development,
      ...test,
      check: `deno check main.ts ${CONFIG_MODULE} && ${cliCheckCommand(runtime)}`,
      ...host.extraTasks,
    };
  }

  return {
    install: 'deno install',
    build: `deno task install && ${manifest.npmBuild.denoCommand}`,
    start,
    ...development,
    ...(manifest.npmBuild.devEntry !== undefined
      ? {
          'start:dev': `deno task install && deno run -A --watch ${denoEnvFile}${manifest.npmBuild.devEntry.path}`,
          'start:debug': `deno task install && deno run -A ${port?.inspectPort === undefined ? '--inspect' : `--inspect=127.0.0.1:${port.inspectPort}`} ${denoEnvFile}${manifest.npmBuild.devEntry.path}`,
        }
      : {}),
    // The generated smoke test boots `createApp()`, which loads the server
    // build, so a fresh project's first `deno task test` needs it as much as
    // `start` does — without it the test fails on a missing build (V8-39).
    test: `deno task build && ${test.test}`,
    'test:e2e': `deno task build && ${test['test:e2e']}`,
    // The development entry runs Vite in-process and needs it installed, but
    // not the production build: Vite serves the route modules itself.
    ...(manifest.npmBuild.devEntry !== undefined
      ? { dev: `deno task install && deno run -A --watch ${manifest.npmBuild.devEntry.path}` }
      : {}),
    check: `deno task build && deno check main.ts ${CONFIG_MODULE} && ${cliCheckCommand(runtime)}`,
    ...host.extraTasks,
  };
}

/**
 * A generated task's invocation of the CLI: a compatible range under Deno, the `setu` bin a
 * member's devDependency installs everywhere else.
 *
 * @param runtime - The project's runtime
 * @param args - The CLI arguments, such as `check` or `workspace build`
 * @returns The command
 */
export function cliCommand(runtime: TargetRuntime, args: string): string {
  return runtime === 'deno'
    ? `deno run -A --no-lock ${frameworkSpecifier('cli', 'deno')} ${args}`
    : `setu ${args}`;
}

/** The exact CLI half of a generated project's check task. */
export function cliCheckCommand(runtime: TargetRuntime): string {
  return runtime === 'deno'
    ? // `--allow-run` is measured (M143j fix 2): on a full-stack project the
      // check compiles every page with esbuild, whose API spawns its native
      // binary by absolute path — under Deno that spawn needs the unscoped
      // grant, and a scoped `--allow-run=esbuild` still fails every page with
      // setu.E018. A REST project needs no spawn and passes without it, but
      // this command is rendered from the runtime alone, so every Deno
      // project's check carries the grant.
      'deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check'
    : cliCommand(runtime, 'check');
}

/** The development entry module the devtool opt-in emits. */
export const DEVTOOL_ENTRY_MODULE = 'main.dev.ts';

/**
 * The tasks the devtool opt-in adds to a generated Deno project's `deno.json`.
 *
 * `dev` differs from `start` only in the entry module and `start`'s
 * `NODE_ENV=production` prefix — its flags come from
 * the same {@linkcode denoPermissions} call and its build prefix from the same
 * `npmBuild` check, so the two tasks cannot drift, and neither carries a
 * scoped `--allow-net`: on Deno 2.9.6 an allowlist governs OUTBOUND as well
 * as bind, so scoping would refuse every database, broker and outbound call
 * the project makes (measured, M98c §3.7). The loopback guarantee is the
 * listener's, not a permission flag's.
 *
 * `check` extends the scaffold gate to include `main.dev.ts`, and retains
 * the pinned CLI wiring check.
 *
 * Rendered here — beside `denoTasks`, reading the same permission helper —
 * rather than in the devtool planner, so both this create-time path and
 * `setu devtool enable`'s merge write byte-identical strings.
 *
 * @param manifest - The template's manifest contributions, for its permissions
 * @returns The `dev` and `check` task bodies
 */
export function devtoolTasks(manifest?: TemplateManifest): Record<string, string> {
  // M131a X88-2: the local `dev` task loads `.env` through the runtime, exactly
  // as the `start` task does, so `dev` differs from `start` only in the entry
  // module and `start`'s `NODE_ENV=production` prefix. A missing Deno dotenv warns
  // and continues; the flag names only a file declared by the manifest.
  const envFile = dotenvFlag('deno', manifest);
  const run = `deno run ${denoPermissions(manifest)} ${envFile}${DEVTOOL_ENTRY_MODULE}`;
  return {
    dev: manifest?.npmBuild === undefined ? run : `deno task build && ${run}`,
    check: `deno check main.ts ${CONFIG_MODULE} ${DEVTOOL_ENTRY_MODULE} && ${cliCheckCommand('deno')}`,
  };
}

/**
 * The line width a generated project is formatted at.
 *
 * Matches the `fmt.lineWidth` the root manifest declares, so source this module
 * emits already satisfies the formatter that project ships with.
 */
// The budget the generated `fmt` config sets; see `root-settings.ts`.
const LINE_WIDTH = GENERATED_LINE_WIDTH;

/**
 * Renders one import statement, wrapped when it would overflow.
 *
 * A generated file has to be formatted the way the project's own
 * `deno fmt` would leave it, since the first thing many projects run is
 * `deno fmt --check`. A single-line import of four long symbols overflows
 * {@linkcode LINE_WIDTH}, and the formatter then rewrites a file the CLI just
 * wrote — which is what made a fresh scaffold fail its own format check.
 *
 * The multi-line form matches `deno fmt`'s output exactly: one symbol per line,
 * two-space indent, trailing comma.
 *
 * @param symbols - The imported bindings, in the order they should appear
 * @param from - The module specifier
 * @returns The statement, without a trailing newline
 */
function renderImport(symbols: readonly string[], from: string): string {
  const sorted = sortSpecifiers(symbols);
  // A type-ONLY import renders in the `import type` form, which is what this
  // repository writes and what a mixed list (`{ createApplication, type X }`)
  // keeps inline. Emitting `{ type X }` for the pure case would hand the
  // generated project a style its own formatter may rewrite.
  const allTypes = sorted.every((specifier) => specifier.startsWith('type '));
  const keyword = allTypes ? 'import type' : 'import';
  const body = allTypes
    ? sorted.map((specifier) => specifier.replace(/^type\s+/, '')).join(', ')
    : sorted.join(', ');
  const oneLine = `${keyword} { ${body} } from '${from}';`;
  if (oneLine.length <= LINE_WIDTH) return oneLine;
  const entries = allTypes
    ? sorted.map((specifier) => `  ${specifier.replace(/^type\s+/, '')},`).join('\n')
    : sorted.map((s) => `  ${s},`).join('\n');
  return `${keyword} {\n${entries}\n} from '${from}';`;
}

/**
 * Orders named import specifiers the way `deno fmt` does.
 *
 * The formatter sorts the bindings inside the braces case-insensitively by the
 * symbol name, ignoring a leading `type ` — so `ServerRouter, type EntryContext`
 * is rewritten to `type EntryContext, ServerRouter` even on a line short enough
 * to leave alone. Emitting them unsorted means the formatter rewrites a file the
 * CLI just wrote.
 *
 * The comparison is by CODE POINT on the lowercased name, never
 * `String.localeCompare`. Measured against `deno fmt`: it orders
 * `$dollar, _under, alpha` — `$` (36) before `_` (95) before the letters — while
 * `localeCompare` deprioritises punctuation and answers `_under, $dollar, alpha`.
 * No template emits a `$`- or `_`-prefixed import today, so the disagreement is
 * latent; it is pinned because a helper whose only job is matching the formatter
 * must not diverge from it silently.
 *
 * @param symbols - The bindings, as written
 * @returns The same bindings in the formatter's order
 */
function sortSpecifiers(symbols: readonly string[]): readonly string[] {
  const bareName = (s: string) => s.replace(/^type\s+/, '').toLowerCase();
  return [...symbols].sort((a, b) => {
    const left = bareName(a);
    const right = bareName(b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
}

/**
 * The permission flags the generated Deno `start` task runs with.
 *
 * Network and environment access are unconditional — every generated project
 * binds a socket and reads configuration. Anything further is the template's
 * to declare, so the default stays least-privilege.
 *
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The space-separated flags
 */
function denoPermissions(manifest?: TemplateManifest): string {
  return [
    ...new Set([
      '--allow-net',
      '--allow-env',
      ...(manifest?.envFilePath === undefined ? [] : ['--allow-read']),
      ...(manifest?.denoPermissions ?? []),
    ]),
  ].join(' ');
}

/**
 * The `compilerOptions` a generated `tsconfig.json` carries.
 *
 * One function for both the Node/Bun manifest and the standalone one a Deno or
 * Workers project gets when its template needs an npm toolchain, so the two can
 * never disagree about how the emitted TypeScript is compiled.
 *
 * Workers gets three more options, because it is the one target whose
 * `tsconfig.json` a generated script type-checks (`npm run check` is
 * `tsc --noEmit`). Without them that script failed on a pristine scaffold:
 * every emitted import carries the `.ts` extension Deno requires, which `tsc`
 * refuses (TS5097) unless `allowImportingTsExtensions` is set — and that option
 * is itself refused unless `noEmit` is. And `@cloudflare/workers-types` is not
 * an `@types/*` package, so `tsc` never loads it unless `types` names it: the
 * devDependency was installed and read by nothing, leaving `cloudflare:workers`
 * an unresolvable module (TS2307) and `KVNamespace` an undeclared name. `lib`
 * drops the DOM, which describes a browser rather than workerd, and which the
 * package's own documentation omits beside it. A template's own options still
 * win, and its own `types` are KEPT beside the Workers ones rather than
 * replacing them.
 *
 * @param runtime - The selected runtime target
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The merged compiler options
 */
function tsconfigOptions(
  runtime: TargetRuntime,
  manifest?: TemplateManifest,
): Record<string, unknown> {
  const template = manifest?.tsconfigCompilerOptions;
  const workers =
    runtime === 'cloudflare-workers'
      ? {
          // A template's own `lib` wins: a frontend build needs the DOM for the code
          // it ships to a browser.
          lib: template?.['lib'] ?? ['ES2022'],
          types: [
            WORKERS_TYPES_PACKAGE,
            // Every Workers project now emits tests that run under `tsx --test`
            // with `node:test` and `node:assert`, so the Node declarations are
            // always named. A full-stack project's single `tsconfig.json` also
            // type-checks a `vite.config.ts` that imports `node:fs`.
            'node',
            ...templateTypes(template),
          ],
        }
      : {};
  // Every npm-manifest target type-checks with its own `tsc` (M111d §3.7), and
  // its imports end in `.ts` — which `tsc` accepts only alongside `noEmit`. A
  // Deno project's `tsconfig.json` serves its frontend build alone.
  // Every full-stack entry now statically imports the JavaScript server build.
  // Extend the existing Workers option to the socket targets as well.
  const checked = {
    ...(runtime === 'deno' ? {} : { allowImportingTsExtensions: true, noEmit: true }),
    ...(manifest?.npmBuild === undefined ? {} : { allowJs: true }),
  };
  // TypeScript 6 includes no `@types/*` package unless `types` names it, so the
  // runtime's own declarations are named — `process` and `node:test` on Node,
  // `bun:test` on Bun. Workers names its own below.
  const runtimeTypes =
    runtime === 'node'
      ? { types: ['node', ...templateTypes(template)] }
      : runtime === 'bun'
        ? { types: ['bun', ...templateTypes(template)] }
        : {};
  return {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    strict: true,
    verbatimModuleSyntax: true,
    skipLibCheck: true,
    ...template,
    ...checked,
    ...runtimeTypes,
    ...workers,
  };
}

/**
 * The `types` a template's compiler options declare, as a list.
 *
 * @param options - The template's `tsconfig.json` compiler options
 * @returns Its `types` entries, or an empty list when it declares none
 */
function templateTypes(options?: Readonly<Record<string, unknown>>): readonly unknown[] {
  const types = options?.['types'];
  return Array.isArray(types) ? types : [];
}

/**
 * The `tsconfig.json` contents for this runtime and template.
 *
 * A frontend build also includes the generated route types, so the type
 * checker sees them beside the project's own files. The broad first entry
 * keeps every other file in scope; narrowing the list would drop `src/` and
 * `main.ts` from the check.
 *
 * @param runtime - The selected runtime target
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The `tsconfig.json` contents
 */
function tsconfigContents(runtime: TargetRuntime, manifest?: TemplateManifest): string {
  return `${JSON.stringify(
    manifest?.npmBuild === undefined
      ? { compilerOptions: tsconfigOptions(runtime, manifest) }
      : {
          compilerOptions: tsconfigOptions(runtime, manifest),
          include: ['**/*', '.react-router/types/**/*'],
        },
    null,
    2,
  )}\n`;
}

/** The ambient type package a Workers project's `tsconfig.json` names. */
const WORKERS_TYPES_PACKAGE = '@cloudflare/workers-types';

/**
 * Every directory a template's frontend toolchain generates.
 *
 * One list feeds all four standalone consumers — `.gitignore`, ESLint's ignores,
 * `.prettierignore`, and Deno's `fmt`/`lint` excludes — so a toolchain that
 * writes typegen output beside its build cannot be ignored by one and linted by
 * another. A template with no npm build contributes nothing.
 *
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The build output first, then any further generated directories
 */
function generatedOutputDirs(manifest?: TemplateManifest): readonly string[] {
  const build = manifest?.npmBuild;
  if (build === undefined) return [];
  return [build.outputDir, ...(build.generatedDirs ?? [])];
}

/**
 * The `compilerOptions` a generated `deno.json` carries.
 *
 * Kept apart from {@linkcode tsconfigOptions} because the two files are read by
 * different toolchains: Vite and `tsc` read `tsconfig.json`, while `deno check`
 * and `deno task start` read this one. The options are entirely the template's
 * to declare — a template emitting JSX needs `jsx`, and one emitting decorated
 * classes needs nothing at all, because the decorator surface is TC39 standard
 * decorators. A template that needs none declares none rather than an empty
 * object, because an option nothing reads is noise. (An earlier revision said
 * "declaring any option REPLACES Deno's default set (M63 D3)" — false, and
 * corrected in the M63 entry of `CLAUDE.md`; the conclusion is unaffected.)
 *
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The compiler options, or undefined when the template declares none,
 * so the key is omitted rather than emitted empty
 */
function denoCompilerOptions(
  manifest?: TemplateManifest,
): Readonly<Record<string, unknown>> | undefined {
  const options = manifest?.denoCompilerOptions;
  return options && Object.keys(options).length > 0 ? options : undefined;
}

/** The secrets a template asks to be generated, which its tests need a value for too. */
function signingSecretNames(manifest?: TemplateManifest): readonly string[] {
  return (manifest?.envVariables ?? [])
    .filter((variable) => variable.generated === 'secret')
    .map((variable) => variable.name);
}

/** The local addresses a template's tests need too: without one they reach the real service. */
function testAddresses(manifest?: TemplateManifest): Record<string, string> {
  return Object.fromEntries(
    (manifest?.envVariables ?? [])
      .filter((variable) => variable.inTests === true)
      .map((variable) => [variable.name, variable.develop ?? '']),
  );
}

/** Whether a template's project starts with a test dotenv file. */
function hasTestFile(manifest?: TemplateManifest): boolean {
  return signingSecretNames(manifest).length > 0 || Object.keys(testAddresses(manifest)).length > 0;
}

/** The README heading over what a fresh clone needs. */
export const AFTER_CLONING_HEADING = '## After cloning';

/**
 * What a README's "After cloning" section says about the dotenv file and the
 * secrets it must hold, wrapped as `deno fmt` lays markdown out.
 *
 * @param envFile - The dotenv file the project loads
 * @param secrets - The secrets a clone must set, in order
 * @returns One or two paragraphs
 * @since 0.15.0
 */
export function cloneEnvText(envFile: string, secrets: readonly string[]): string {
  const copy = wrapProse(
    `Copy \`${envFile}.example\` to \`${envFile}\` and fill in your local values.`,
  );
  if (secrets.length === 0) return copy;
  const names = secrets.map((name) => `\`${name}\``).join(', ');
  return `${copy}\n\n${wrapProse(`Set ${names} in \`${envFile}\` to a random value of at least 32 characters. Run \`openssl rand -hex 32\` to generate each value. The test scripts load their own values from the tracked \`.env.test\`.`)}`;
}

/**
 * Renders only the runtime's dotenv fragment, shared by local start and test scripts.
 *
 * @param runtime - The runtime executing the generated command
 * @param manifest - The declared dotenv path, when present
 * @returns An env-file flag followed by a space, or an empty fragment
 */
function dotenvFlag(runtime: TargetRuntime, manifest?: TemplateManifest): string {
  if (runtime === 'cloudflare-workers') return '';
  if (runtime === 'deno')
    return manifest?.envFilePath === undefined ? '' : `--env-file=${manifest.envFilePath} `;
  const path = manifest?.envFilePath ?? '.env';
  return runtime === 'bun'
    ? path === '.env'
      ? ''
      : `--env-file=${path} `
    : nodeDotenvFlags([path]);
}

/**
 * The `test` and `test:e2e` scripts a generated npm project runs.
 *
 * One owner for both manifest paths: a Node or Bun project merges them through
 * {@linkcode npmScripts}, and a Workers project — whose manifest comes from
 * `standaloneNpmFiles` — gets the same commands there (V10-23). Workers keeps
 * `node:test` as its harness and gets no dotenv flag; the generated tests start
 * the Worker on workerd through wrangler.
 *
 * A template with a frontend build builds first in both scripts, because the
 * entry a test boots imports the compiled server module.
 *
 * @param runtime - The selected runtime target
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The `test` and `test:e2e` scripts
 */
function generatedTestScripts(
  runtime: TargetRuntime,
  manifest?: TemplateManifest,
): Record<string, string> {
  // Tests take their values from the test files and the shell, never from the project's
  // own dotenv file. `bun test` loads `.env` by itself until any `--env-file` is named;
  // a named file that is missing is skipped in silence (measured on Bun 1.4.5 and 1.5.0).
  // Node reports a missing file, so its flag waits until the project has a test file.
  const envFile =
    runtime === 'bun'
      ? `--env-file=${ENV_TEST_FILE} --env-file=${ENV_TEST_FILE}.local `
      : hasTestFile(manifest)
        ? envTestFlag(runtime)
        : '';
  // A3 applies to every target, not just the Deno ones: `setu generate module`
  // emits a `<name>.test.ts` here too, and before this nothing could run it.
  // Each runtime's own runner, matching the harness the schematic emits — `bun
  // test` for `bun:test`, and `node --test` under the same loader `start` uses,
  // since the generated test is TypeScript.
  // Every Worker a test file starts runs the build `wrangler.toml` names, and each
  // build empties the folder the others read, so those files run one at a time.
  const oneAtATime =
    runtime === 'cloudflare-workers' && manifest?.npmBuild !== undefined
      ? '--test-concurrency=1 '
      : '';
  const test =
    runtime === 'bun'
      ? `bun test ${envFile}--path-ignore-patterns='**/*.e2e.test.ts'`
      : `${NODE_RUNNER} ${envFile}--test --test-force-exit ${oneAtATime}'**/!(*.e2e).test.ts'`;
  const e2e =
    runtime === 'bun'
      ? `bun test ${envFile}.e2e.test`
      : `${NODE_RUNNER} ${envFile}--test --test-force-exit ${oneAtATime}'**/*.e2e.test.ts'`;
  const build = runtime === 'cloudflare-workers' ? 'npm run build' : manifest?.npmBuild?.script;
  return manifest?.npmBuild === undefined
    ? { test, 'test:e2e': e2e }
    : { test: `${build} && ${test}`, 'test:e2e': `${build} && ${e2e}` };
}

/**
 * The check a generated Node `start` script runs first (M131b, X87-3): without
 * a build, `node dist/main.js` dies with a raw `MODULE_NOT_FOUND` trace, so
 * this names the build script instead. Part of `start` itself rather than a
 * `prestart`, because pnpm and Bun do not run pre-scripts by default; the
 * double quotes work in both `sh` and `cmd`. `--input-type=commonjs` keeps
 * `require` defined when Node 22 runs with
 * `NODE_OPTIONS=--experimental-default-type=module`.
 */
export const NODE_START_BUILD_CHECK = `node --input-type=commonjs -e "require('node:fs').existsSync('dist/main.js')||(console.error('dist/main.js is missing; run the build script first'),process.exitCode=1)"`;

/**
 * The `scripts` a generated `package.json` carries.
 *
 * Node builds type-check and bundle; Bun builds only a declared frontend.
 * Production start consumes existing output. Tests build only the frontend,
 * and development runs source through the runtime's own runner.
 *
 * @param runtime - The selected runtime target
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The scripts block
 */
function npmScripts(
  runtime: TargetRuntime,
  manifest?: TemplateManifest,
  port?: EntryPort,
): Record<string, string> {
  const devEntry = manifest?.npmBuild?.devEntry;
  const frontend = manifest?.npmBuild?.script;
  const entry = devEntry?.path ?? 'main.ts';
  const bun = runtime === 'bun';
  // M131a X88-2: a local start script loads the project's dotenv file into the
  // environment before the process starts (the plugin options are evaluated in
  // createApp(), before any plugin runs, so only the process environment is
  // available there). The file is the one the project declares (`--dotenv
  // local.env` included; CodeRabbit #543), `.env` by default. Node uses
  // `--env-file-if-exists` (safe when the file is absent); Bun loads `.env`
  // itself and takes `--env-file=` for any other name (measured, Bun 1.4: a
  // missing file is tolerated). Production images and Compose keep the platform
  // environment and pass no flag (the image CMD runs the entry directly, never
  // `npm start`), so this flag cannot reach a container.
  const envFile = dotenvFlag(runtime, manifest);
  // M131a X88-4: Node runs the OpenTelemetry preload first, so the hook is in
  // place before any driver loads. Bun gets none (see telemetry-preload.ts).
  const preload = bun ? '' : `${TELEMETRY_PRELOAD_FLAG} `;
  const nodeFlags = `${preload}${envFile}`;
  // A frontend build writes the generated route types; regenerating them first
  // keeps every type check reading fresh types, not a stale tree.
  const typegen = frontend === undefined ? '' : 'react-router typegen && ';
  return {
    ...(bun
      ? frontend === undefined
        ? {}
        : { build: `${typegen}${frontend}` }
      : {
          build: `${typegen}${frontend === undefined ? '' : `${frontend} && `}tsc --noEmit && setu build`,
        }),
    start: bun
      ? `NODE_ENV=production bun ${envFile}run main.ts`
      : `${NODE_START_BUILD_CHECK} && node --import "data:text/javascript,process.env.NODE_ENV??='production'" ${nodeFlags}--enable-source-maps dist/main.js`,
    'start:dev':
      devEntry === undefined
        ? bun
          ? `bun ${envFile}--watch main.ts`
          : // tsx reads its subcommand from the first argument: a flag before
            // `watch` makes tsx run a file named `watch`.
            `${NODE_RUNNER} watch ${nodeFlags}main.ts`
        : bun
          ? `bun ${envFile}--watch run ${entry}`
          : `${NODE_RUNNER} watch ${nodeFlags}${entry}`,
    'start:debug': bun
      ? `bun ${envFile}${port?.inspectPort === undefined ? '--inspect' : `--inspect=127.0.0.1:${port.inspectPort}`} ${entry}`
      : `node ${nodeFlags}${port?.inspectPort === undefined ? '--inspect' : `--inspect=127.0.0.1:${port.inspectPort}`} --import tsx ${entry}`,
    ...generatedTestScripts(runtime, manifest),
    ...(frontend === undefined
      ? {}
      : { check: `${typegen}${frontend} && tsc --noEmit && setu check` }),
  };
}

/**
 * The command a generated Node project runs its TypeScript entry with.
 *
 * NOT `node --experimental-strip-types`. Node's built-in TypeScript support
 * ERASES types without transforming code, so it cannot run the decorated half
 * of this framework: V8 has not shipped decorators, so even a TC39 STANDARD
 * decorator is a bare `SyntaxError: Invalid or unexpected token` there, and the
 * constructor parameter property `setu generate module` emits needs a transform
 * of its own.
 *
 * Re-measured on Node v24 after the move to standard decorators: plain `node`
 * and `node --experimental-strip-types` both reject a standard method decorator
 * outright, while `tsx` runs the decorator, the parameter property, and
 * `context.metadata` correctly. The generated `tsconfig.json` needs no
 * `experimentalDecorators` — nothing this framework emits is a legacy decorator
 * any more.
 */
const NODE_RUNNER = 'tsx';

/**
 * The `@types/node` range a generated project pins.
 *
 * One constant because two targets now need it: every Node project, whose entry
 * registers a shutdown listener on `process`, and a Workers project with an npm
 * build, whose single `tsconfig.json` type-checks a `vite.config.ts` that
 * imports `node:fs`.
 */
const NODE_TYPES_RANGE = '^24.0.0';

/** Wrangler minor tested by the generated Workers templates. */
export const WRANGLER_PIN = '~4.172.1';

/** Compatibility date of the workerd version bundled with the Wrangler pin. */
export const WORKERS_COMPATIBILITY_DATE = '2026-12-07';

/**
 * npm packages a generated project needs because of its RUNTIME, not its
 * template.
 *
 * Kept apart from {@linkcode TemplateManifest.npmDevDependencies}, which is a
 * per-template concern, because this one is per-target: every Node project
 * needs it, and every Workers project needs it too now that its tests run under
 * {@linkcode NODE_RUNNER}. Bun compiles TypeScript outright and the Deno target
 * never invokes that runner.
 *
 * @param runtime - The selected runtime target
 * @returns devDependencies to merge, empty for Deno
 */
function runtimeDevDependencies(runtime: TargetRuntime): Readonly<Record<string, string>> {
  // Node: see NODE_RUNNER — source development and tests invoke it, so it must be
  // installed. `@types/node` is what declares the `process` the entry's shutdown
  // listener registers on; without it a generated project's own `tsc` reports an
  // undeclared name while `tsx` runs the file regardless, so nothing but this
  // would catch it.
  if (runtime === 'node') return { '@types/node': NODE_TYPES_RANGE, tsx: '^4.20.0' };
  // Bun gets `@types/bun` rather than `@types/node`: it is the package Bun's own
  // documentation prescribes, and it supplies the `process` declarations by
  // depending on `@types/node` — so the entry's listener type-checks without the
  // project claiming to be a Node one.
  if (runtime === 'bun') return { '@types/bun': '^1.2.0' };
  // X9-4: a Workers project had NO type-checker. `wrangler` bundles with
  // esbuild, which strips types without checking them, and `deno check` resolves
  // `cloudflare:workers` to an untyped module — so `DurableObject` becomes `any`
  // and the README's own Durable Object snippet fails with TS2339/TS4112 under
  // the only checker present. `tsc` reads the `tsconfig.json` the scaffold
  // already emitted and nothing consumed.
  //
  // `wrangler` and its types are pinned as a SET (TypeScript comes from the
  // shared npm tooling, `npm-tooling.ts`), because they are not independent: a
  // `wrangler` release declares a peer range or a dependency on `@cloudflare/workers-types`
  // starting at its own bundled workerd date, and npm refuses an install whose
  // ranges do not intersect. `wrangler` moved that peer from `^4` to `^5` inside
  // its 4.x line (4.100.0 declares `^4.20260611.1`, 4.130.0 `^5.20260908.1`),
  // so the `^4.0.0` this used to emit resolved to a release that refused the
  // `^4.20250109.0` types pin beside it, and `npm install` — the first step the
  // CLI prints — failed with ERESOLVE on every new Workers project. `^4` was
  // never a promise about that peer, so `wrangler` is held to the tested minor:
  // a patch release keeps the peer major (its floor still moves, which the `^5`
  // range absorbs), while a minor that changes it is admitted only by bumping
  // this pin. The guarded `npm install` in `workers-install-e2e.test.ts` is what
  // fails first when an upstream release breaks the set. 4.172.1's
  // miniflare pins ws 8.23.1, undici 7.30.2 and sharp 0.35.5: older
  // pins carry more High advisories that land in every generated project.
  if (runtime === 'cloudflare-workers') {
    return {
      wrangler: WRANGLER_PIN,
      [WORKERS_TYPES_PACKAGE]: '^5.20261023.1',
      // The generated tests boot the Worker through wrangler's test harness
      // under `tsx --test`, so the runner must be installed. `@types/node`
      // declares the `node:test`, `node:assert` and `process` surfaces those
      // tests use; it also covers a full-stack project's `vite.config.ts`,
      // which imports `node:fs`.
      '@types/node': NODE_TYPES_RANGE,
      tsx: '^4.20.0',
    };
  }
  return {};
}

/**
 * The npm manifest files a Deno or Workers project needs.
 *
 * Two independent reasons, and the second is unconditional:
 *
 * - **A template with a frontend build.** Those targets carry a `deno.json` and
 *   no `package.json`, so an npm toolchain would otherwise have nowhere to be
 *   declared. Only one template needs this.
 * - **Cloudflare Workers, always.** `wrangler` bundles with esbuild, which
 *   resolves no Deno import map, so every Workers
 *   project needs its framework packages in a `package.json` regardless of
 *   template.
 *
 * Returns nothing for any other Deno project.
 *
 * @param projectName - The project directory and manifest name
 * @param runtime - The selected runtime target; Workers always gets a manifest
 * @param host - The resolved host, read for the framework packages Workers pins
 * @param manifest - The template's manifest contributions, when it declares them
 * @returns The files to add, or an empty list
 */
function standaloneNpmFiles(
  projectName: string,
  runtime: TargetRuntime,
  host: ResolvedHost,
  manifest?: TemplateManifest,
): readonly GeneratedFile[] {
  // Keyed on the BUILD SCRIPT, not on the presence of dev dependencies: a Deno or
  // Workers project needs an npm manifest only when it has an npm build to run.
  // A template that declares dev dependencies for another reason (the `@std`
  // packages the module schematic's emitted test imports, which reach Deno
  // through the import map instead) must not acquire a package.json — that
  // switches Deno to node_modules resolution.
  // Workers ALWAYS needs one: `wrangler` bundles `src/index.ts` with esbuild,
  // which resolves no Deno import map, so a project
  // declaring its framework packages only in `deno.json` fails `wrangler dev`
  // with one `Could not resolve "@setu-ts/…"` per package — while the CLI's own
  // next-step hint already said `npm install && npx wrangler dev`. There was
  // simply nothing to install. Deno is deliberately excluded: it resolves
  // through the import map, and a package.json switches it to node_modules.
  const onWorkers = runtime === 'cloudflare-workers';
  if (manifest?.npmBuild === undefined && !onWorkers) return [];

  const dependencies = {
    ...(onWorkers ? npmDependencies(host, runtime) : {}),
    ...manifest?.npmDependencies,
  };
  const devDependencies = {
    // Through the same helper the Node branch uses, so runtime-level
    // devDependencies have ONE home. Inlining Workers' here meant a package
    // added to that helper would be silently ignored on this path.
    ...runtimeDevDependencies(runtime),
    ...(onWorkers
      ? { ...NPM_TOOLING_DEV_DEPENDENCIES, '@setu-ts/cli': frameworkSpecifier('cli', 'npm') }
      : {}),
    ...manifest?.npmDevDependencies,
  };
  const scripts = {
    ...(manifest?.npmBuild === undefined ? {} : { build: manifest.npmBuild.script }),
    ...(onWorkers
      ? {
          ...NPM_TOOLING_SCRIPTS,
          // The same commands the Node arm runs (V10-23): the generated tests
          // use `node:test` under `tsx`, and boot the Worker on workerd.
          ...generatedTestScripts(runtime, manifest),
          // A template with a build has its Workers entry import the compiled
          // server module, which does not exist until that build runs. The
          // check therefore builds first, the same order `start` and `test`
          // use. Every form then runs the CLI wiring check after TypeScript.
          ...(manifest?.npmBuild === undefined
            ? {}
            : { check: 'react-router typegen && npm run build && tsc --noEmit && setu check' }),
          dev: 'wrangler dev',
          deploy: 'wrangler deploy',
        }
      : {}),
  };

  return [
    {
      path: 'package.json',
      contents: `${JSON.stringify(
        {
          name: projectName,
          version: '0.1.0',
          private: true,
          type: 'module',
          // Emitted unconditionally: this function returns early unless the
          // target is Workers or the template has an npm build, and both of
          // those always contribute a script, a dependency and a devDependency.
          // Guarding each one added three branches no combination can reach.
          scripts,
          dependencies,
          ...scarfOptOut(dependencies),
          devDependencies,
        },
        null,
        2,
      )}\n`,
    },
    {
      path: 'tsconfig.json',
      contents: tsconfigContents(runtime, manifest),
    },
    ...(onWorkers ? npmToolingFiles(generatedOutputDirs(manifest)) : []),
  ];
}

/**
 * The endpoint each first-party plugin registers at its default path.
 *
 * The CLI never passes these plugins a custom path, so the defaults are what a
 * generated project serves. Order is the order the README lists them in.
 */
const PLUGIN_ROUTES: Readonly<Record<string, readonly ServedRoute[]>> = {
  'health-plugin': [
    { path: '/health', purpose: 'aggregated health of every registered indicator' },
    { path: '/live', purpose: 'liveness probe' },
    { path: '/ready', purpose: 'readiness probe' },
  ],
  'metrics-plugin': [{ path: '/metrics', purpose: 'Prometheus metrics' }],
  'openapi-plugin': [
    { path: '/docs', purpose: 'Swagger UI for the API' },
    { path: '/openapi.json', purpose: 'the OpenAPI document' },
  ],
};

/**
 * Every route a generated project serves out of the box.
 *
 * A plugin-list host serves the hello-world route its config module registers;
 * a factory-composed host declares its own `/` among its routes. Plugin
 * endpoints come from the wirings, or from what the factory says it composes.
 *
 * @param host - The resolved template host
 * @returns The routes, in README order
 */
export function servedRoutes(host: ResolvedHost): readonly ServedRoute[] {
  const plugins = new Set([
    ...packagesOf(host.plugins, host.middleware),
    ...(host.appFactory?.composes ?? []),
  ]);
  return [
    ...(host.appFactory === undefined
      ? [{ path: '/', purpose: 'the hello-world route in `setu.config.ts`' }]
      : []),
    ...host.routes,
    ...Object.entries(PLUGIN_ROUTES).flatMap(([pkg, routes]) => (plugins.has(pkg) ? routes : [])),
  ];
}

/**
 * The README section listing what a fresh project serves.
 *
 * The lead-in names the address rather than pointing at startup output, because
 * only Deno's server prints one: a Node or Bun project starts silently.
 *
 * @param host - The resolved template host
 * @param runtime - The selected runtime target
 * @param port - Where the entry gets its port, for a workspace member
 * @returns The section, starting and ending with a blank line
 */
function servedRoutesSection(host: ResolvedHost, runtime: TargetRuntime, port?: EntryPort): string {
  const where =
    runtime === 'cloudflare-workers'
      ? 'Under `npx wrangler dev`, at `http://localhost:8787`'
      : port === undefined
        ? 'At `http://localhost:3000` (set `PORT` to change it)'
        : `On the port \`${port.from}\` exports`;
  const routes = servedRoutes(host);
  const lines = routes.map((route) => `- \`${route.path}\` — ${route.purpose}`);
  const workersNote =
    runtime === 'cloudflare-workers' &&
    ['/live', '/ready', '/metrics'].every((path) => routes.some((route) => route.path === path))
      ? `\n${wrapProse('Cloudflare does not probe a Worker: `/live` and `/ready` answer an external uptime monitor. Each isolate keeps its own metrics, so `/metrics` reports only the isolate that answers the scrape.')}\n`
      : '';
  return `\n## What it serves\n\n${where}:\n\n${lines.join('\n')}\n${workersNote}`;
}

const WORKERS_QUEUE_NAME_MAX = 63;

/** The project-name budget after reserving the longest generated queue suffix. */
export function workersQueueProjectNameLimit(host: ResolvedHost): number {
  const suffixLengths = host.workerExports.flatMap((entry) =>
    entry.routes.flatMap(({ queueName, deadLetterQueueName }) =>
      deadLetterQueueName === undefined
        ? [queueName.length]
        : [queueName.length, deadLetterQueueName.length],
    ),
  );
  const longestSuffix = Math.max(0, ...suffixLengths);
  return longestSuffix === 0 ? WORKERS_QUEUE_NAME_MAX : WORKERS_QUEUE_NAME_MAX - 1 - longestSuffix;
}

/**
 * Qualifies a queue suffix with its owning project's name.
 *
 * @param projectName - The Worker name
 * @param suffix - The template's queue suffix
 * @returns The queue name shared by configuration, dispatch and deployment
 * @throws {RangeError} If the resulting queue name exceeds Cloudflare's name rules
 */
function workersQueueName(projectName: string, suffix: string): string {
  const name = `${projectName}-${suffix}`;
  if (!isWorkerNameSafe(name)) {
    throw new RangeError(
      `Cloudflare queue "${name}" must use lowercase letters, digits and hyphens and fit in ${WORKERS_QUEUE_NAME_MAX} characters.`,
    );
  }
  return name;
}

/**
 * Renders the deployment steps shared by every Workers host.
 *
 * @param host - The host declaring generated secrets
 * @param queues - The project-scoped queues to create
 * @returns The Workers deployment section
 */
function workersDeploySection(host: ResolvedHost, queues: readonly string[]): string {
  const secrets =
    host.manifest?.envVariables?.filter((variable) => variable.generated === 'secret') ?? [];
  // The same condition that writes `.dev.vars` (any declared variable).
  const devVars = (host.manifest?.envVariables?.length ?? 0) > 0;
  const setup = [
    ...queues.map((queue) => `npx wrangler queues create ${queue}`),
    ...secrets.map((variable) => `npx wrangler secret put ${variable.name}`),
  ];
  return `
## Deploy

Before the first deploy, fill in any \`wrangler.toml\` binding the project uses: the commented
stanzas there are placeholders.${devVars ? ' `.dev.vars` is local only.' : ''}
${setup.length === 0 ? '' : `\n\`\`\`bash\n${setup.join('\n')}\n\`\`\`\n`}
\`\`\`bash
npm run deploy
\`\`\`

This runs \`wrangler deploy\`.
`;
}

/** The README heading `setu new --broker` and a standalone `setu add` write for local backends. */
export const LOCAL_TRANSPORT_HEADING = '## Local transport services';

/**
 * The README section for the local backing services in `docker/compose.yaml`.
 *
 * One renderer for `setu new --broker` and for a standalone `setu add` that
 * selects a connected backend, so a project gets the same section either way.
 * It includes no leading heading separator of its own beyond one blank line.
 *
 * @param transportNotes - Each selected transport's operational note, already
 *   wrapped and joined, or the empty string
 * @param envFile - The dotenv file whose tracked `<file>.example` the project has;
 *   omitted when it has none, so the section names no file that is not there
 * @param lead - The opening sentence for services that are not all transports
 *   (Mailpit, Qdrant, pgvector, PostgreSQL from `setu add`); the transport sentence otherwise
 * @returns The section, starting with a newline and ending with one
 * @since 0.13.0
 */
export function renderLocalTransportSection(
  transportNotes: string,
  envFile: string | undefined,
  lead?: string,
): string {
  const variables =
    envFile === undefined
      ? 'Connection variables with a local default are listed in the dotenv file; set any others before starting.'
      : `Connection variables with a local default are listed in \`${envFile}.example\`; set any others before starting. A container does not read \`${envFile}\`.`;
  const opening =
    lead === undefined
      ? 'Start these FIRST: the transport plugins you selected ' +
        'connect while the application registers, and\ndo not retry, so `start` fails against a ' +
        'backend that is not listening yet.'
      : wrapProse(lead);
  return (
    `\n${LOCAL_TRANSPORT_HEADING}\n\n${opening}\n\n\`\`\`bash\ndocker compose -f ${BROKER_COMPOSE_FILE} up -d\n\`\`\`\n\n` +
    `${wrapProse(`${variables} Pass each variable to a container, for example with \`docker run -e NAME=value\`.`)}\n` +
    transportNotes
  );
}

/**
 * The README's production note on the operational routes served on the
 * application port. Only a proxy restriction limits who reaches them; moving a
 * route or turning the UI off changes its path or page, not its reach.
 *
 * @param metrics - Whether MetricsPlugin serves `/metrics`
 * @param openapi - Whether OpenApiPlugin serves `/docs` and `/openapi.json`
 * @returns The paragraph with its leading blank line, or `''` when neither is served
 */
export function exposureParagraph(metrics: boolean, openapi: boolean): string {
  if (!metrics && !openapi) return '';
  const routes = [
    ...(metrics ? ['`/metrics`'] : []),
    ...(openapi ? ['`/docs`', '`/openapi.json`'] : []),
  ];
  const changes = [
    ...(openapi
      ? [
          "turning the UI off with OpenApiPlugin's `swagger: false`",
          'moving `/docs` with its `endpoint` and `/openapi.json` with its `specEndpoint`',
        ]
      : []),
    ...(metrics ? ["moving `/metrics` with MetricsPlugin's `endpoint`"] : []),
  ];
  const list =
    changes.length === 1
      ? changes[0]!
      : `${changes.slice(0, -1).join(', ')} or ${changes[changes.length - 1]!}`;
  const sentence = `${list.charAt(0).toUpperCase()}${list.slice(1)} changes a path or a page, not who can reach it.`;
  const one = routes.length === 1;
  return `\n\n${wrapProse(`${routes.join(', ')} ${one ? 'is' : 'are'} served on the application port to anyone who can reach it: restrict ${one ? 'it' : 'them'} at the proxy. ${sentence}`)}`;
}

/**
 * Builds the file set for one runtime target and host.
 *
 * @param projectName - The project directory and manifest name
 * @param runtime - The selected runtime target
 * @param host - The resolved template host: its plugins, middleware, imports,
 * extra source files, and manifest additions
 * @param port - Where the entry gets its port, when it is not the literal
 * default (a workspace member imports it)
 * @param options - Optional secret generator for ignored local configuration
 * @returns The files to create, relative to the project root
 * @throws {RangeError} If a generated Workers queue name violates Cloudflare's name rules
 */
export function projectFiles(
  projectName: string,
  runtime: TargetRuntime,
  host: ResolvedHost,
  port?: EntryPort,
  options?: { readonly secret?: () => string },
): readonly GeneratedFile[] {
  const workerExports = host.workerExports.map((entry) => ({
    ...entry,
    routes: entry.routes.map((route) => ({
      ...route,
      queueName: workersQueueName(projectName, route.queueName),
      ...(route.deadLetterQueueName === undefined
        ? {}
        : { deadLetterQueueName: workersQueueName(projectName, route.deadLetterQueueName) }),
    })),
  }));
  const workerQueues = [
    ...new Set(
      workerExports.flatMap((entry) =>
        entry.routes.flatMap(({ queueName, deadLetterQueueName }) =>
          deadLetterQueueName === undefined ? [queueName] : [queueName, deadLetterQueueName],
        ),
      ),
    ),
  ];
  const manifest = host.manifest;
  const generatedVariables =
    manifest?.envVariables?.filter((variable) => variable.generated === 'secret') ?? [];
  // A broker-selected project ships the Compose file that starts its own
  // backing services; without this line the scaffold cannot complete
  // app.start() until the reader discovers the file on their own.
  const hasBrokerServices = host.files.some((file) => file.path === BROKER_COMPOSE_FILE);
  // A selected transport's operational note (NATS's subject scope, Pub/Sub's
  // missing topic creation). Wrapped programmatically at the emitted width: the
  // workspace README already reflows its own note this way, and hand-wrapping a
  // paragraph whose interpolated values change length fails `fmt --check` (X2-4).
  const transportNotes =
    (host.transportNotes ?? []).length === 0
      ? ''
      : `\n${(host.transportNotes ?? []).map((note) => wrapProse(note)).join('\n\n')}\n`;
  const localEnv =
    manifest?.envFilePath ??
    (runtime === 'cloudflare-workers' && (manifest?.envVariables?.length ?? 0) > 0
      ? '.dev.vars'
      : undefined);
  const install =
    runtime === 'deno' ? 'deno install' : runtime === 'bun' ? 'bun install' : 'npm install';
  const cloneSetup =
    localEnv === undefined
      ? ''
      : `\n\n${cloneEnvText(
          localEnv,
          generatedVariables.map(({ name }) => name),
        )}`;
  const readme = `# ${projectName}

A [Setu-TS](${siteUrl('')}) project targeting \`${runtime}\`.

${AFTER_CLONING_HEADING}

Run \`${install}\` to install dependencies.${cloneSetup}
${
  hasBrokerServices
    ? // Wrapped exactly as `deno fmt` reflows markdown at the emitted
      // lineWidth: 100. Hand-wrapping it anywhere else makes a fresh
      // broker-selected scaffold fail its own `fmt --check` (M63 D6).
      // "the plugins you selected", never "the messaging and queue plugins":
      // the two flags are independent, so `--broker redis` alone leaves
      // `QueuePlugin()` in memory, connecting to nothing.
      renderLocalTransportSection(transportNotes, host.manifest?.envFilePath)
    : ''
}
## Run

\`\`\`bash
${
  runtime === 'deno'
    ? 'deno task start:dev'
    : runtime === 'cloudflare-workers'
      ? 'npx wrangler dev'
      : runtime === 'bun'
        ? 'bun run start:dev'
        : 'npm run start:dev'
}
\`\`\`
${servedRoutesSection(host, runtime, port)}
${
  runtime !== 'cloudflare-workers' && manifest?.npmBuild?.devEntry !== undefined
    ? `## Develop\n\n\`\`\`bash\n${
        runtime === 'deno'
          ? 'deno task dev'
          : runtime === 'bun'
            ? 'bun run start:dev'
            : 'npm run start:dev'
      }\n\`\`\`\n\nServes the app through Vite, so an edited route renders on the next request with no restart.${port === undefined ? ' Vite\nlistens on VITE_PORT (default 5173)' : '\nApplication and Vite ports come from setu.workspace.json'}; open the app's own port.\n\n`
    : ''
}${
    host.devtoolPort === undefined
      ? ''
      : `## Devtool\n\nRun \`${runtime === 'deno' ? 'deno task dev' : 'npm run dev'}\` with session credentials from the devtool launcher. The connector listens on\n127.0.0.1:${host.devtoolPort}; enter this port in the devtool client.\n\n`
  }## Generate code

\`\`\`bash
${cliInvocation(runtime)} generate module billing
${cliInvocation(runtime)} generate --help
\`\`\`
${manifest?.readmeSection === undefined ? '' : `\n${typeof manifest.readmeSection === 'string' ? manifest.readmeSection : manifest.readmeSection(cliInvocation(runtime), runtime, port !== undefined, host)}`}${
    runtime === 'cloudflare-workers'
      ? ''
      : `
## Production

\`\`\`bash
${runtime === 'deno' ? `${manifest?.npmBuild === undefined ? '' : 'deno task build\n'}deno task start` : runtime === 'bun' ? `${manifest?.npmBuild === undefined ? '' : 'bun run build\n'}bun run start` : 'npm run build\nnpm start'}
\`\`\`

${wrapProse(runtime === 'node' ? `The build type-checks, checks CLI wiring and bundles the service into dist/. The start script uses a data-URL preload to default NODE_ENV to production before imports, keeping any preset value. Run npm test before building an image${host.plugins.some((plugin) => ['di-plugin', 'decorator-plugin'].includes(plugin.pkg)) ? ': DI graph validation happens at boot.' : '.'}` : 'The service runs TypeScript source; a full-stack project builds its frontend before production.')}${exposureParagraph(
          host.appFactory !== undefined ||
            host.plugins.some((plugin) => plugin.pkg === 'metrics-plugin'),
          host.appFactory !== undefined ||
            host.plugins.some((plugin) => plugin.pkg === 'openapi-plugin'),
        )}
${
  port === undefined
    ? `
\`\`\`bash
docker build -t ${projectName} .
docker run --rm -p 3000:3000 ${generatedVariables.map((variable) => `-e ${variable.name} `).join('')}${projectName}
\`\`\`${generatedVariables.map((variable) => `\n\n${wrapProse(`Set ${variable.name} in the shell to a value of at least 32 characters. The development value in .env is not copied into the image.`)}`).join('')}
`
    : ''
}`
  }`;

  // Deno's nodeModulesDir: 'auto' creates node_modules for standalone projects too.
  const testSecrets = signingSecretNames(manifest);
  // Output folders are anchored: a feature module named `coverage` or `dist` is source.
  const gitignore = `node_modules/\n/coverage/\n.setu-ts/write.lock/\n.env\n.env.*\n!.env.example\n${
    hasTestFile(manifest) ? `${ENV_TEST_IGNORE_LINE}\n` : ''
  }${runtime === 'node' ? '/dist/\n' : ''}${runtime === 'cloudflare-workers' ? '.wrangler/\n' : ''}${
    // A frontend build's output and its typegen directory are generated, so
    // they are ignored like any other build artifact — the generated file used
    // to list only `coverage/` and the env file, which left a minified bundle
    // tracked (D2) and a `.react-router/` typegen directory committed.
    generatedOutputDirs(manifest)
      .map((dir) => `/${dir}/\n`)
      .join('')
  }${manifest?.envFilePath === undefined || manifest.envFilePath === '.env' ? '' : `${manifest.envFilePath}\n!${manifest.envFilePath}.example\n`}${
    // M113d §3.10: on Workers the local variables live in `.dev.vars` (the file
    // `wrangler dev` reads), never committed.
    runtime === 'cloudflare-workers' ? '.dev.vars\n.dev.vars.*\n!.dev.vars.example\n' : ''
  }`;

  const files: GeneratedFile[] = [
    { path: 'README.md', contents: readme },
    { path: '.gitignore', contents: gitignore },
    ...(runtime !== 'cloudflare-workers' && port === undefined
      ? [
          { path: 'Dockerfile', contents: renderDockerfile(workspaceProfile(runtime), false) },
          {
            path: '.dockerignore',
            contents: renderDockerignore(
              'standalone',
              manifest?.envFilePath === undefined || manifest.envFilePath === '.env'
                ? []
                : [manifest.envFilePath],
            ),
          },
        ]
      : []),
  ];

  if (runtime === 'cloudflare-workers') {
    files[0] = {
      path: 'README.md',
      contents: `${readme}${workersDeploySection(host, workerQueues)}\n## Testing\n\nThe tests boot the real Worker on workerd through wrangler, so they run in the platform\nenvironment with the bindings \`wrangler.toml\` declares:\n\n\`\`\`bash\nnpm test\nnpm run test:e2e\n\`\`\`\n`,
    };
  }

  files.push(
    { path: 'test/support/server.ts', managed: true, contents: renderTestServer(runtime) },
    {
      path: 'test/e2e/app.e2e.test.ts',
      contents: renderAppE2e(runtime, [
        ...(host.appFactory !== undefined || host.plugins.some((p) => p.pkg === 'health-plugin')
          ? ['/health', '/ready']
          : ['/']),
        ...host.routes
          .filter((route) => route.path.startsWith('/greetings'))
          .map((route) => route.path.replace(':name', 'Setu')),
      ]),
    },
  );
  const hasAppFactory = host.appFactory !== undefined;
  const path =
    hasAppFactory || host.plugins.some((p) => p.pkg === 'health-plugin') ? '/health' : '/';
  // A factory host composes a starter that serves SSR pages (full-stack
  // today). `/health` stays 200 when `populateLoadContext` throws, so the
  // smoke test also requests `/` — through `fetch`, because an SSR body
  // streams and `inject()` refuses one, with the body consumed so the
  // test's resource sanitizer does not report a leak.
  const ssrProbe = hasAppFactory
    ? `
      // The SSR home page streams, which inject() refuses — request it
      // through fetch, and consume the body so the resource sanitizer
      // does not report a leak.
      const page = await app.fetch(new Request('http://localhost/'));
      ${renderEquals(runtime, 'page.status', '200')}
      await page.text();`
    : '';
  // A Workers app boots through workerd rather than in process, because a
  // template may need the bindings its `wrangler.toml` declares (V10-23). The
  // same exported `startTestServer()` hides the difference from every caller.
  const appTest =
    runtime === 'cloudflare-workers'
      ? `${testHarnessFor(runtime).imports}
import { startTestServer } from './support/server.ts';

describe('application composition', () => {
  it('serves its smoke-test endpoint', async () => {
    const server = await startTestServer();
    try {
      const response = await fetch(server.baseUrl + '${path}');
      ${renderEquals(runtime, 'response.status', '200')}
    } finally {
      await server.stop();
    }
  });
});
`
      : `${testHarnessFor(runtime).imports}
import { createTestApplication } from './support/app.ts';

describe('application composition', () => {
  it('serves its smoke-test endpoint', async () => {
    const app = await createTestApplication();
    try {
      const response = await app.inject({ method: 'GET', url: '${path}' });
      ${renderEquals(runtime, 'response.statusCode', '200')}${ssrProbe}
    } finally {
      await app.stop();
    }
  });
});
`;
  files.push({ path: 'test/app.test.ts', contents: appTest });
  // Written once: test/app.test.ts and every later `g module` test build the
  // application through it, so `setu add`'s offline note names one file (D3).
  // A Workers project's tests boot the Worker and take no such file.
  if (runtime !== 'cloudflare-workers') {
    files.push({ path: APP_SUPPORT_PATH, createOnly: true, contents: renderTestAppSupport() });
  }

  // A workspace member is the only caller that passes a port, and a member
  // inherits every root-level install policy instead of carrying its own: the
  // workspace root already declares it for every member, and Deno refuses some
  // root settings outright in a member (`nodeModulesDir` is the precedent).
  const isWorkspaceMember = port !== undefined;
  if (runtime === 'deno') {
    const compilerOptions = denoCompilerOptions(manifest);
    files.push({
      path: 'deno.json',
      contents: `${JSON.stringify(
        {
          tasks: denoTasks(runtime, host, manifest, port),
          ...(isWorkspaceMember ? {} : rootManifestSettings(generatedOutputDirs(manifest))),
          // A `package.json` switches Deno to node_modules resolution, and the
          // full-stack template is the one that emits one on a Deno target. A
          // pristine scaffold then failed its OWN `check:app` on a cold
          // checkout — `Could not resolve "@react-router/fs-routes", but found
          // it in a package.json` — advising a task the project did not have
          // (X5-4). `apps/full-stack` calls this setting load-bearing and sets
          // it; the renderer never did.
          //
          // Refused in a workspace member, where the root declares it instead.
          //
          // Every standalone Deno project carries it too (M111d §3.4): the
          // `setu` CLI runs on Node and imports `setu.config.ts` through Node
          // resolution, which cannot read this import map — `deno install`
          // links `node_modules/@setu-ts/*` under this setting, and that link
          // is what the import resolves through.
          ...(!isWorkspaceMember ? { nodeModulesDir: 'auto' } : {}),
          // Declared by the template rather than fixed here: `deno check` reads
          // this file, and what it needs depends on what the template emits —
          // JSX needs `jsx`, and decorated classes need nothing, because the
          // decorator surface is TC39 standard decorators.
          ...(compilerOptions === undefined ? {} : { compilerOptions }),
          imports: frameworkImports(host, runtime),
        },
        null,
        2,
      )}\n`,
    });

    // These targets have no npm manifest in the fixed set, so a template that
    // needs one — a frontend build — gets a standalone file rather than a
    // merge. Framework packages stay in the import map above; only the
    // template's own npm dependencies appear here.
    const npmFiles = standaloneNpmFiles(projectName, runtime, host, manifest);
    for (const file of npmFiles) files.push(file);
  } else if (runtime === 'cloudflare-workers') {
    for (const file of standaloneNpmFiles(projectName, runtime, host, manifest)) files.push(file);
  } else {
    files.push({
      path: 'package.json',
      contents: `${JSON.stringify(
        {
          name: projectName,
          version: '0.1.0',
          type: 'module',
          scripts: {
            ...NPM_TOOLING_SCRIPTS,
            ...npmScripts(runtime, manifest, port),
            ...host.extraScripts,
          },
          dependencies: npmDependencies(host, runtime),
          ...scarfOptOut(npmDependencies(host, runtime)),
          // Runtime-level first, so a template that pins its own copy of the
          // same package wins — the template knows what its build needs.
          //
          // Emitted unconditionally: this branch serves Node and Bun, and both
          // now contribute a runtime devDependency of their own (the TypeScript
          // runner and the `process` declarations the entry's shutdown listener
          // needs). The empty-object guard that used to sit here covered the
          // Bun-with-no-template case and became unreachable, so it is gone
          // rather than left as a branch no input can take.
          devDependencies: {
            ...npmDevFrameworkDependencies(host, runtime),
            ...runtimeDevDependencies(runtime),
            ...NPM_TOOLING_DEV_DEPENDENCIES,
            '@setu-ts/cli': frameworkSpecifier('cli', 'npm'),
            ...host.extraDevDependencies,
            ...manifest?.npmDevDependencies,
          },
        },
        null,
        2,
      )}\n`,
    });
    files.push({
      path: 'tsconfig.json',
      contents: tsconfigContents(runtime, manifest),
    });
    for (const file of npmToolingFiles(generatedOutputDirs(manifest))) files.push(file);
    if (runtime === 'node') {
      files.push({ path: TELEMETRY_PRELOAD_PATH, contents: TELEMETRY_PRELOAD_CONTENTS });
    }
  }

  // The dependency-age cooldown is a root-level install policy for npm and Bun
  // too, so a standalone project carries it at its own root and a member is
  // never emitted one: npm and Bun both read the root file when installing from
  // a member directory, so a workspace root carries it once for every member
  // (the workspace root files render it for a Node root). Deno needs none here —
  // its own `minimumDependencyAge` above already covers a Deno project,
  // including the full-stack template's `package.json`.
  if (!isWorkspaceMember && runtime === 'bun') {
    files.push({ path: BUNFIG_FILE, contents: `[install]\n${renderReleaseAgeBunInstall()}` });
  }
  if (!isWorkspaceMember && (runtime === 'node' || runtime === 'cloudflare-workers')) {
    files.push({ path: '.npmrc', contents: renderReleaseAgeNpmrc() });
  }

  files.push({
    path: CONFIG_MODULE,
    contents: configModule(runtime, withApiTitle(host, projectName)),
  });
  if (host.devtoolPort !== undefined) {
    files.push(
      renderDevtoolSources(new Set(frameworkPackages(host, runtime)), {
        project: projectName,
        envKeys: manifest?.envVariables?.map((variable) => variable.name) ?? [],
        authorization: host.plugins.some(
          (plugin) => plugin.pkg === 'auth-plugin' && /\brbac\s*:/.test(plugin.args ?? ''),
        ),
        customBackplane: host.plugins.some(
          (plugin) =>
            plugin.pkg === 'realtime-backplane-plugin' &&
            /transport:\s*'custom'/.test(plugin.args ?? ''),
        ),
      }),
    );
  }

  if (manifest?.envFilePath !== undefined) {
    files.push({
      path: manifest.envFilePath,
      contents: envFileContents(
        manifest.envVariables ?? [],
        options?.secret ?? generateSecret,
        manifest.envFilePath,
      ),
      // Owner-only from creation: a later `setu add auth|session` writes a signing secret into
      // it, and an existing file keeps its mode (M140c audit N2).
      secret: true,
    });
    files.push({
      path: `${manifest.envFilePath}.example`,
      contents: envExampleContents(manifest.envFilePath, manifest.envVariables ?? []),
    });
  } else if (
    runtime === 'cloudflare-workers' &&
    manifest?.envVariables !== undefined &&
    manifest.envVariables.length > 0
  ) {
    // M113d §3.10: on Workers the manifest's envFilePath is removed (a Worker
    // has no filesystem to read `.env` from), so the same envVariables render
    // `.dev.vars` — the file `wrangler dev` reads — and a committed example.
    files.push({
      path: '.dev.vars',
      contents: envFileContents(
        manifest.envVariables ?? [],
        options?.secret ?? generateSecret,
        '.dev.vars',
      ),
      // Owner-only from creation: a later `setu add auth|session` writes a signing secret into
      // it, and an existing file keeps its mode (M140c audit N2).
      secret: true,
    });
    files.push({
      path: '.dev.vars.example',
      contents: envExampleContents('.dev.vars', manifest.envVariables ?? []),
    });
  }

  // Committed, unlike the files above: a clone has none of those, and its tests
  // still have to start the application.
  const testFile = withTestSecrets(
    undefined,
    testSecrets,
    options?.secret ?? generateSecret,
    testAddresses(manifest),
  );
  if (testFile !== undefined) files.push({ path: ENV_TEST_FILE, contents: testFile });

  if (runtime === 'cloudflare-workers') {
    files.push({
      path: 'src/index.ts',
      contents: workersEntry(
        workerExports,
        host.entryReExports,
        host.appFactory?.parameter === undefined
          ? undefined
          : {
              importLine: "import * as serverBuild from '../build/server/index.js';",
              argument: '{ serverBuild }',
            },
      ),
    });
    files.push({
      path: 'wrangler.toml',
      // Match the pinned Wrangler's workerd so local development accepts the
      // date. Request abort signals must be enabled explicitly at this date.
      contents: `name = "${projectName}"
main = "src/index.ts"
compatibility_date = "${WORKERS_COMPATIBILITY_DATE}"
compatibility_flags = ["nodejs_compat"]

# Platform bindings reach the application through the \`env\` argument of the
# \`fetch\` handler, which \`src/index.ts\` threads into \`${CONFIG_EXPORT}()\`.
# Register \`CloudflarePlugin\` from @setu-ts/cloudflare-plugin to serve the
# cache, storage, database, queue, messaging and realtime capabilities from the
# bindings below. Add a package with \`${cliInvocation(runtime)} add cloudflare\`.
#
# Uncomment the bindings you use. When a plugin option names a binding,
# declare it here so the plugin can resolve it at startup.
#
# KV — CloudflarePlugin({ cache: { binding: 'CACHE_KV' } })
# [[kv_namespaces]]
# binding = "CACHE_KV"
# id = "<your-kv-namespace-id>"
#
# R2 — CloudflarePlugin({ storage: { binding: 'UPLOADS' } })
# [[r2_buckets]]
# binding = "UPLOADS"
# bucket_name = "<your-bucket-name>"
#
# D1 — new D1Adapter(env.DB) handed to DatabasePlugin({ type: 'custom' })
# [[d1_databases]]
# binding = "DB"
# database_name = "<your-database-name>"
# database_id = "<your-database-id>"
#
# Queues, PRODUCER — CloudflarePlugin({ queue: { binding: 'JOBS' } })
# [[queues.producers]]
# binding = "JOBS"
# queue = "<your-queue-name>"
#
${
  host.workerExports.some((entry) => entry.name === 'queue')
    ? '# Queues, CONSUMER — drives the `queue` export in src/index.ts.'
    : `# Queues, CONSUMER — Cloudflare delivers batches to a \`queue\` export, which
# src/index.ts does not have yet. Add one beside \`fetch\`:
# Import IQueueMessageBatch (type) and createQueueHandler from @setu-ts/cloudflare-plugin.
# async queue(batch: IQueueMessageBatch, env: Record<string, unknown>): Promise<void> {
#   await withApplication(env, (app) => createQueueHandler(app)(batch));
# },`
}
# \`max_batch_timeout = 0\` is REQUIRED for brokered request/reply: the default
# of 5s alone exhausts the 5000ms default request budget.
# A consumer needs a dead-letter decision, or process() refuses: name a second
# producer binding — CloudflarePlugin({ queue: { binding: 'JOBS', deadLetterQueue: 'JOBS_DLQ' } })
# — or set deadLetterQueue: false to discard exhausted jobs.
# [[queues.consumers]]
# queue = "<your-queue-name>"
# dead_letter_queue = "<your-dead-letter-queue-name>"
# max_batch_size = 10
# max_batch_timeout = 0
#
# Durable Objects support the realtime backplane and distributed locks.
# Export the class from the Worker that owns it. The class delegates to
# the core provided by the plugin.
# CloudflarePlugin({ durableObject: { binding: 'REALTIME', topic: '…' } })
# [[durable_objects.bindings]]
# name = "REALTIME"
# class_name = "RealtimeBackplaneObject"
# script_name = "<worker-that-owns-the-class>"
#
# One Worker calls another through a service binding.
# [[services]]
# binding = "BILLING"
# service = "billing-worker"
#
# [[migrations]]
# tag = "v1"
# new_sqlite_classes = ["RealtimeBackplaneObject"]
#
# Cron Triggers — Cloudflare runs a \`scheduled\` export, which src/index.ts does not have.
# Add one beside \`fetch\`; import WorkersCron, createScheduledHandler and the type
# IScheduledController from @setu-ts/cloudflare-plugin. Import CAPABILITIES and the
# type ILogger from @setu-ts/common. Register LoggerPlugin for this example.
# async scheduled(controller: IScheduledController, env: Record<string, unknown>): Promise<void> {
#   await withApplication(env, async (app) => {
#     const logger = app.services.get<ILogger>(CAPABILITIES.LOGGER);
#     const cron = new WorkersCron({ logger });
#     // One handler per expression in [triggers] below; each can reach app.
#     cron.on('0 * * * *', async () => {
#       // the scheduled work, using app
#     });
#     await createScheduledHandler(cron)(controller);
#   });
# },
# The cloudflare-plugin README, "Queues, Cron Triggers, and the edge cache", shows the registry.
# SchedulerPlugin cannot honour runtime schedule() calls on Workers, so the schedule lives here.
# [triggers]
# crons = ["0 * * * *"]
${typeof host.wranglerToml === 'string' ? host.wranglerToml : host.wranglerToml((suffix) => workersQueueName(projectName, suffix))}`,
    });
  } else {
    files.push({
      path: 'main.ts',
      contents: serveEntry(runtime, port, manifest?.npmBuild !== undefined),
    });
  }

  // Every server runtime, never Workers: the entry runs Vite in-process and
  // binds sockets, which an isolate cannot.
  const devEntry = host.manifest?.npmBuild?.devEntry;
  if (runtime !== 'cloudflare-workers' && devEntry !== undefined) {
    files.push({
      path: devEntry.path,
      contents:
        devEntry.path === 'dev.ts'
          ? renderFullStackDevEntry(port, runtime).contents
          : devEntry.contents,
    });
  }

  // Template source files last. Any path colliding with the fixed set above is
  // reported by the caller's overwrite check rather than silently winning.
  for (const extra of host.files) {
    // Static template files can name a runnable CLI command for the target.
    files.push({
      path: extra.path,
      contents: extra.contents
        .replaceAll('{{cliInvocation}}', cliInvocation(runtime))
        // A project name holds letters, digits, dots and dashes only: plain JSX text.
        .replace("{/* projectName */ 'Setu-TS'}", () => projectName),
    });
  }

  return files;
}
