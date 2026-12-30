/**
 * LocalizationPlugin — registers an `ILocalizer` under
 * `CAPABILITIES.LOCALIZATION`, the locale resolution middleware at priority 45,
 * an opt-in catalogue route, and a `localization` health indicator.
 *
 * Option shapes are refused at construction; catalogues are validated at
 * `register()` (a `source` is loaded there), so a translation gap fails
 * startup rather than a request. After `register()` the plugin holds no
 * backend and nothing to release, so it declares no `onClose`.
 *
 * @module
 * @since 0.9.0
 */
import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { validateCatalogues, validateSupportedLocales } from '../catalogue/validate.ts';
import type { LocalizationPluginOptions } from '../interfaces/index.ts';
import { localeMiddleware } from '../middleware/locale-middleware.ts';
import { checks, readMiddlewareSettings } from '../options.ts';
import {
  registerCatalogueRoute,
  validateBasePath,
  validateCacheControl,
  validateKeyPrefixes,
} from '../routes/catalogue-route.ts';
import { createLocalizer } from '../service/localizer.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'localization-plugin';

/** Default middleware priority: after tenant (40), before logging (100). */
const DEFAULT_PRIORITY = 45;

/** Refuses a `timeZone` the runtime's `Intl` cannot use, naming it. */
function validateTimeZone(timeZone: unknown): string | undefined {
  if (timeZone === undefined) {
    return undefined;
  }
  if (typeof timeZone === 'string') {
    try {
      new Intl.DateTimeFormat('en', { timeZone });
      return timeZone;
    } catch {
      // Falls through to the refusal below.
    }
  }
  throw new RangeError(
    `localization-plugin: timeZone ${JSON.stringify(timeZone)} is not an IANA time zone ` +
      "this runtime's Intl recognizes.",
  );
}

/**
 * Creates the LocalizationPlugin.
 *
 * @param options - Supported locales, catalogues (or a source), and the
 *   resolution, formatting and route settings
 * @returns The plugin instance
 * @throws {TypeError | RangeError} If an option is malformed: an empty or
 *   invalid `supportedLocales`, both or neither of `catalogues`/`source`, an
 *   unknown `timeZone`, a non-integer `middleware.priority`, a bad
 *   `exposeCatalogues.basePath`, or any other option checked at construction
 * @example
 * ```typescript
 * import { createApplication } from '@setu-ts/kernel';
 * import { RuntimePlugin } from '@setu-ts/runtime';
 * import { LocalizationPlugin } from '@setu-ts/localization-plugin';
 *
 * const app = createApplication({
 *   plugins: [
 *     RuntimePlugin(),
 *     LocalizationPlugin({
 *       supportedLocales: ['en', 'de'],
 *       catalogues: {
 *         en: { greeting: 'Hello {name}' },
 *         de: { greeting: 'Hallo {name}' },
 *       },
 *     }),
 *   ],
 * });
 * ```
 * @since 0.9.0
 */
export function LocalizationPlugin(options: LocalizationPluginOptions): IPlugin {
  const checked = checks.required.object('options', options);
  const supported = validateSupportedLocales(checked.supportedLocales);
  const allowPartialCatalogues = checks.boolean(
    'allowPartialCatalogues',
    checked.allowPartialCatalogues,
  );
  const onMissing = checks.oneOf('onMissing', checked.onMissing, ['key', 'throw']);
  const tenantLocale = checks.func('tenantLocale', checked.tenantLocale);
  const catalogues = checked.catalogues;
  const source = checks.object('source', checked.source);
  if (source !== undefined) {
    checks.required.func('source.load', source.load);
  }
  const hasCatalogues = catalogues !== undefined;
  const hasSource = source !== undefined;
  if (hasCatalogues === hasSource) {
    throw new TypeError(
      'localization-plugin: supply exactly one of `catalogues` (static) and `source` ' +
        '(loaded once at register()).',
    );
  }
  const timeZone = validateTimeZone(checked.timeZone);
  const middleware = checks.object('middleware', checked.middleware) ?? {};
  const enabled = checks.boolean('middleware.enabled', middleware.enabled);
  const settings = readMiddlewareSettings(middleware, 'middleware.');
  const priority = middleware.priority === undefined ? DEFAULT_PRIORITY : middleware.priority;
  if (!Number.isInteger(priority)) {
    throw new TypeError('localization-plugin: middleware.priority must be an integer.');
  }
  const exposeCatalogues = checks.object('exposeCatalogues', checked.exposeCatalogues);
  const basePath =
    exposeCatalogues === undefined ? undefined : validateBasePath(exposeCatalogues.basePath);
  const cacheControl = validateCacheControl(exposeCatalogues?.cacheControl);
  const keyPrefixes = validateKeyPrefixes(exposeCatalogues?.keyPrefixes);
  const sourceName = source === undefined ? undefined : checks.text('source.name', source.name);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.LOCALIZATION],
    // The logger orders first so a partial-catalogue warning raised during
    // `register()` reaches it. Nothing else is resolved at registration — the
    // tenant default is read per request, which middleware PRIORITY (40 < 45)
    // orders, so no tenancy edge is declared.
    optionalDependencies: [CAPABILITIES.LOGGER],
    async register(ctx: IPluginContext): Promise<void> {
      const raw = source === undefined ? catalogues : await source.load();
      const store = validateCatalogues(supported, raw, allowPartialCatalogues === true, (message) =>
        ctx.logger?.warn(message),
      );
      ctx.services.register(
        CAPABILITIES.LOCALIZATION,
        createLocalizer({
          store,
          onMissing: onMissing ?? 'key',
          timeZone,
          logger: () => ctx.logger,
        }),
      );
      if (enabled !== false) {
        ctx.middleware.add(
          localeMiddleware({
            supportedLocales: supported,
            ...(settings.query === undefined ? {} : { query: settings.query }),
            ...(settings.cookie === undefined ? {} : { cookie: settings.cookie }),
            ...(settings.exclude === undefined ? {} : { exclude: settings.exclude }),
            ...(tenantLocale === undefined ? {} : { tenantLocale }),
          }),
          { priority, name: 'locale' },
        );
      }
      if (basePath !== undefined) {
        registerCatalogueRoute(ctx.router, basePath, store, cacheControl, keyPrefixes);
      }
      const sourceLabel =
        source === undefined
          ? 'static'
          : `injected${sourceName === undefined ? '' : `:${sourceName}`}`;
      // No backend remains after `register()`, so `up` is the honest status and
      // the live `data` carries the real facts (the M92 `view` precedent).
      ctx.health.register('localization', () =>
        Promise.resolve({
          status: 'up' as const,
          data: { locales: supported.length, default: supported[0], source: sourceLabel },
        }),
      );
    },
  };
}
