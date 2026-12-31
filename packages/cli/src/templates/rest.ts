/**
 * The `rest` project template.
 *
 * @module
 */
import type { MiddlewareWiring, TemplateDefinition, Wiring } from './registry.ts';
import { WORKERS_CLIENT_ADDRESS } from './workers-client-address.ts';
import { FUNCTIONAL_MODULE_MANIFEST } from './module-seam.ts';
import { FUNCTIONAL_SERVICES_SEAM } from '../seams/services.ts';
import { REST_SHOWCASE, REST_SHOWCASE_FILES } from './rest-showcase.ts';
import { CLASS_BASED_SHOWCASE_EXAMPLE, GREETING_ROUTES } from './class-based-showcase.ts';
import type { TemplateRecipe } from './style.ts';
import { composeHost } from './style.ts';

/**
 * Always first: the kernel makes the `runtime` capability mandatory at `start()`.
 *
 * On Cloudflare Workers it takes the Worker's `env`, which is the only way any
 * variable or secret reaches the application there — without it `runtime.env`
 * is empty and `ConfigPlugin` reads nothing. Object bindings (KV, R2, D1) are
 * filtered out of `runtime.env` and reached through `CloudflarePlugin`.
 */
export const RUNTIME_WIRING: Wiring = {
  pkg: 'runtime',
  symbol: 'RuntimePlugin',
  // Matches rest-starter's DEFAULT_STARTER_MAX_BODY_BYTES without a starter dependency.
  args: '{ maxBodyBytes: 1_048_576 }',
  workersArgs: '{ env, ...(waitUntil ? { waitUntil } : {}), maxBodyBytes: 1_048_576 }',
};

/**
 * The REST plugin set, exported so `microservice` composes from it rather than
 * repeating the list.
 */
export const REST_PLUGINS: readonly Wiring[] = [
  RUNTIME_WIRING,
  // No `args` here on purpose: the dotenv path is template MANIFEST data, and
  // `configModule` renders it through one shared `renderConfigOptions`. A
  // literal here as well would be a second source of truth that `--dotenv`
  // silently overrides.
  { pkg: 'config-plugin', symbol: 'ConfigPlugin' },
  // Request logging is opted into by the scaffold, not by the plugin's default:
  // the probe paths are excluded so a kubelet's `/live`, `/ready`, `/health` and
  // a scrape's `/metrics` do not write a line per poll.
  {
    pkg: 'logger-plugin',
    symbol: 'LoggerPlugin',
    // Pre-wrapped at the indentation the config renderer places an array entry
    // (six spaces) so the emitted call is exactly what `deno fmt` produces: the
    // one-line form is 103 characters against the generated `lineWidth: 100`,
    // so a fresh scaffold failed its own `deno fmt --check` (M113h §3.9).
    args: "{\n        transport: 'pino',\n        requestLogging: true,\n        excludePaths: ['/live', '/ready', '/health', '/metrics'],\n      }",
  },
  // `errorFormat: 'rfc9457'` makes a validation failure answer in the same
  // Problem Details shape the `errorHandler` below emits for thrown errors
  // (C3): before this, the two disagreed on format in a scaffolded project.
  { pkg: 'validation-plugin', symbol: 'ValidationPlugin', args: "{ errorFormat: 'rfc9457' }" },
  {
    pkg: 'http-security-plugin',
    symbol: 'HttpSecurityPlugin',
    args: '{ requestSize: { maxBodySize: 1_048_576 } }',
    workersArgs: `{ ${WORKERS_CLIENT_ADDRESS}, requestSize: { maxBodySize: 1_048_576 } }`,
  },
  { pkg: 'health-plugin', symbol: 'HealthPlugin' },
  { pkg: 'metrics-plugin', symbol: 'MetricsPlugin' },
  // `errorSchema: 'rfc9457'` documents the Problem Details body the
  // validation and error-handler wirings above answer with (M137b §3.8).
  { pkg: 'openapi-plugin', symbol: 'OpenApiPlugin', args: "{ errorSchema: 'rfc9457' }" },
];

/**
 * Middleware added with `app.middleware.add(...)`.
 *
 * Kept separate from the plugin list because `@setu-ts/exceptions`
 * ships a `MiddlewareFunction`, NOT an `IPlugin` — emitting
 * `ExceptionsPlugin()` would name a symbol that does not exist.
 */
export const REST_MIDDLEWARE: readonly MiddlewareWiring[] = [
  // `priority: 0` is load-bearing, not cosmetic: `errorHandler`'s contract
  // requires it be the OUTERMOST middleware. At the pipeline default of 500 it
  // sits inside every middleware these templates register — security-headers
  // (10), metrics (20), ip-security (35), CORS (38), request-size (180),
  // csrf (270), plus telemetry (30) in the microservice set — so a throw from any
  // of them escapes to the adapter backstop: a bare 500 with no error body and
  // no error log. Nothing first-party registers at or below 0, so this slot is
  // unambiguous rather than merely early.
  {
    pkg: 'exceptions',
    symbol: 'errorHandler',
    args: "{ format: 'rfc9457' }",
    addOptions: { priority: 0, name: 'error-handler' },
  },
];

/**
 * The REST composition as data: the plugin set, middleware, manifest and the
 * per-style showcase.
 *
 * Both style hosts are built from this one recipe by {@linkcode composeHost},
 * so `rest` and `rest --style class-based` share every input and differ only
 * in what the style adds.
 */
export const REST_RECIPE: TemplateRecipe = {
  plugins: REST_PLUGINS,
  middleware: REST_MIDDLEWARE,
  manifest: FUNCTIONAL_MODULE_MANIFEST,
  runtimeSwaps: {
    'cloudflare-workers': {
      removePackages: ['openapi-plugin'],
      addPlugins: [
        {
          pkg: 'openapi-plugin',
          symbol: 'OpenApiPlugin',
          args: "{ swagger: { assets: 'cdn' }, errorSchema: 'rfc9457' }",
        },
      ],
    },
  },
  showcase: {
    // The functional showcase is a function controller reaching its plain
    // service by a direct import, exactly as the functional generators do.
    functional: {
      // The services barrel is not a registration, so no seam scaffolds it: `setu sync` would add it.
      files: [
        ...REST_SHOWCASE_FILES,
        {
          path: FUNCTIONAL_SERVICES_SEAM.barrel,
          contents: FUNCTIONAL_SERVICES_SEAM.renderBarrel({ service: [REST_SHOWCASE] }),
        },
      ],
      seeded: { controller: [REST_SHOWCASE], service: [REST_SHOWCASE] },
      routes: GREETING_ROUTES,
    },
    // The class-based showcase is a decorated controller and an injected
    // service, seeded into the controller and service barrels.
    'class-based': CLASS_BASED_SHOWCASE_EXAMPLE,
  },
};

/**
 * `rest` — an opinionated REST API: configuration, logging, validation,
 * security headers, health probes, metrics, OpenAPI, and structured errors.
 *
 * `database-plugin` and `auth-plugin` are deliberately absent despite the
 * ROADMAP's REST starter listing them: both need real credentials before they
 * do anything, so scaffolding them yields a project that starts and then fails
 * at first use. Every plugin here constructs with no configuration.
 *
 * Supported on all four runtime targets.
 */
export const REST_TEMPLATE: TemplateDefinition = {
  name: 'rest',
  description: 'REST API — config, logging, validation, security, health, metrics, OpenAPI',
  ...composeHost(REST_RECIPE, 'functional'),
  classBased: composeHost(REST_RECIPE, 'class-based'),
};
