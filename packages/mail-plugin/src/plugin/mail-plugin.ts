/**
 * MailPlugin — registers an {@linkcode IMailer} under `CAPABILITIES.MAIL`,
 * backed by a pluggable provider (log, SMTP, SES, SendGrid).
 *
 * @module
 */
import type {
  HealthCheckResult,
  IMailer,
  IMailEventSource,
  IPlugin,
  IPluginContext,
  IViewEngine,
  MailInterceptor,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  PLUGIN_PRIORITY,
  describeValueKind,
  resolveProbeTiming,
} from '@setu-ts/common';
import type {
  LogMailProviderOptions,
  MailProvider,
  MailProviderOptions,
  MailProviderType,
  MailTemplate,
  SendGridMailProviderOptions,
  SesMailProviderOptions,
  SmtpMailProviderOptions,
} from '../interfaces/index.ts';
import { MailEventSource, resolveMailEventOptions } from '../events/mail-event-source.ts';
import { MailService } from '../services/mail-service.ts';
import { isComponentTemplate, TemplateEngine } from '../templates/template-engine.ts';
import { LogProvider, type LogProviderOptions } from '../providers/log-provider.ts';
import { SmtpProvider } from '../providers/smtp-provider.ts';
import { SesProvider } from '../providers/ses-provider.ts';
import { SendGridProvider } from '../providers/sendgrid-provider.ts';
import type { MailPluginOptions } from '../interfaces/index.ts';
import {
  checks,
  readDefaultFrom,
  readLogOptions,
  readSendGridOptions,
  readSesOptions,
  readSmtpOptions,
  readTemplates,
  requireSendGridApiKey,
  requireSmtpTarget,
} from '../option-checks.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'mail-plugin';

/** Default provider backend. */
const DEFAULT_PROVIDER: MailProviderType = 'log';

/**
 * Builds the provider adapter for the configured backend.
 *
 * @param type - The provider backend id
 * @param options - Provider-specific options
 * @param ctx - The plugin context (for `ctx.logger` on the `log` provider)
 * @returns The provider adapter
 * @throws {Error} If the provider type is unsupported
 */
export function createProvider(
  type: MailProviderType,
  options: MailProviderOptions,
  ctx: IPluginContext,
): MailProvider {
  // `type` selects the arm, so each case reads its own option object: the
  // union `MailProviderOptions` has no member common to every arm.
  switch (type) {
    case 'log':
      return new LogProvider(buildLogOptions(options as LogMailProviderOptions, ctx));
    case 'smtp': {
      const smtp = options as SmtpMailProviderOptions;
      return new SmtpProvider(
        {
          host: smtp.host,
          port: smtp.port,
          secure: smtp.secure,
          auth: smtp.auth,
          transport: smtp.transport,
          requireTls: smtp.requireTls,
          tls: smtp.tls,
          connectionTimeoutMs: smtp.connectionTimeoutMs,
          greetingTimeoutMs: smtp.greetingTimeoutMs,
          socketTimeoutMs: smtp.socketTimeoutMs,
          dnsTtlMs: smtp.dnsTtlMs,
        },
        {
          dns: ctx.runtime.dns,
          hrtime: () => ctx.runtime.hrtime(),
          timing: resolveProbeTiming(ctx.runtime),
        },
      );
    }
    case 'ses': {
      const ses = options as SesMailProviderOptions;
      return new SesProvider({
        region: ses.region,
        accessKeyId: ses.accessKeyId,
        secretAccessKey: ses.secretAccessKey,
        endpoint: ses.endpoint,
        requestTimeoutMs: ses.requestTimeoutMs,
        client: ses.client,
        timing: resolveProbeTiming(ctx.runtime),
      });
    }
    case 'sendgrid': {
      const sendgrid = options as SendGridMailProviderOptions;
      return new SendGridProvider({
        apiKey: sendgrid.apiKey,
        endpoint: sendgrid.endpoint,
        http: sendgrid.http,
        requestTimeoutMs: sendgrid.requestTimeoutMs,
        timing: resolveProbeTiming(ctx.runtime),
      });
    }
    default:
      throw new Error(`Unsupported mail provider: ${type as string}`);
  }
}

/**
 * Validates the `interceptors` option when the plugin is created. A non-array
 * value or a non-function element is a configuration error, refused here with a
 * `TypeError` — before any provider connects and long before the first send.
 * Returns a snapshot copy, so a later edit to the caller's array cannot change
 * what the service runs.
 *
 * @param value - The raw `MailPluginOptions.interceptors` value
 * @returns A copy of the interceptors, or `undefined` when none were configured
 * @throws {TypeError} When the value is not an array or an element is not a function
 */
function validateInterceptors(value: unknown): readonly MailInterceptor[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new TypeError(
      `MailPlugin options.interceptors must be an array of interceptor functions; received ${describeValueKind(value)}`,
    );
  }
  // `Array.isArray` narrows `value` to `any[]`; rebinding it as `readonly
  // unknown[]` keeps every element `unknown`, so the typeof check below is the
  // real gate rather than a formality over `any`.
  const items: readonly unknown[] = value;
  const interceptors: MailInterceptor[] = [];
  for (const interceptor of items) {
    if (typeof interceptor !== 'function') {
      throw new TypeError(
        `MailPlugin options.interceptors must contain only interceptor functions; received ${describeValueKind(interceptor)}`,
      );
    }
    // The check proves it is a function; the option's declared type is
    // `MailInterceptor`, so this cast bridges the runtime fact and the type.
    interceptors.push(interceptor as MailInterceptor);
  }
  return interceptors;
}

/**
 * Creates the MailPlugin.
 *
 * Registers an {@linkcode IMailer} under `CAPABILITIES.MAIL` and an
 * {@linkcode IMailEventSource} under `CAPABILITIES.MAIL_EVENTS`. The default
 * provider is `'log'` (zero dependency, every runtime).
 *
 * @example
 * ```typescript
 * import { MailPlugin } from '@setu-ts/mail-plugin';
 *
 * app.register(MailPlugin({
 *   provider: 'sendgrid',
 *   options: { apiKey: config.get('SENDGRID_API_KEY') },
 *   defaults: { from: 'noreply@myapp.com' },
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} When `options.interceptors` is not an array of functions,
 *   when an `smtp` configuration names neither `options.host` nor
 *   `options.transport`, or when a `sendgrid` configuration names no non-empty
 *   `options.apiKey`
 * @throws {RangeError} When a limit in `options.events` is out of range
 * @since 0.1.0
 */
export function MailPlugin(options?: MailPluginOptions): IPlugin {
  const checked = checks.object('options', options);
  const providerType =
    checks.oneOf('provider', checked?.provider, ['log', 'smtp', 'ses', 'sendgrid'] as const) ??
    DEFAULT_PROVIDER;
  const providerOptions = checks.object('options.options', checked?.options);
  if (providerOptions !== undefined) {
    // The checks read by name and accept `unknown` values, so the union's
    // arm for this provider is read through its own input shape.
    switch (providerType) {
      case 'smtp':
        readSmtpOptions(providerOptions as Record<string, unknown>);
        break;
      case 'ses':
        readSesOptions(providerOptions as Record<string, unknown>);
        break;
      case 'sendgrid':
        readSendGridOptions(providerOptions as Record<string, unknown>);
        break;
      case 'log':
        readLogOptions(providerOptions as Record<string, unknown>);
        break;
    }
  }
  // The shape checks above refuse an empty or non-string host/apiKey when
  // `options` is present; these refuse the two backends whose target is
  // missing altogether, including when `options` is missing. A directly
  // built provider still refuses in `connect()`/its constructor.
  if (providerType === 'smtp') {
    requireSmtpTarget(providerOptions);
  }
  if (providerType === 'sendgrid') {
    requireSendGridApiKey(providerOptions);
  }
  const defaults = checks.object('defaults', checked?.defaults);
  // Refused at creation with the same text a directly built MailService
  // refuses its `defaultFrom` with: one helper, so neither entry point can
  // drift from the other.
  const defaultFrom = defaults === undefined ? undefined : readDefaultFrom(defaults.from);
  const templates = readTemplates(
    checked?.templates as Readonly<Record<string, unknown>> | undefined,
  );
  const events = checks.object('events', checked?.events);
  const eventOptions = resolveMailEventOptions(events ?? {});
  // Refused at creation, before the plugin can be registered: a malformed
  // interceptor list is a configuration error, not a first-send surprise.
  const interceptors = validateInterceptors(checked?.interceptors);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    // The VIEW edge is what makes the `register()`-time engine lookup a
    // contract rather than plugin-order luck: the resolver orders an optional
    // dependency first (`plugin-resolver.ts`), and `view-plugin` declares no
    // edge of its own, so this cannot form a cycle (the M90i P1 class).
    optionalDependencies: [CAPABILITIES.LOGGER, CAPABILITIES.VIEW],
    provides: [CAPABILITIES.MAIL, CAPABILITIES.MAIL_EVENTS],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      // Templates are validated BEFORE the provider connects: a component
      // template with no view provider is a configuration error, and it must
      // be the error the developer sees — not masked by, or paid for after,
      // the provider's lazy SDK import. Resolved once, here, so it fails at
      // startup naming both remedies rather than on the first `sendTemplate`.
      const engine = new TemplateEngine(templates, resolveViewEngine(ctx, templates));

      const provider = createProvider(providerType, providerOptions ?? {}, ctx);
      await provider.connect();
      // The event source is created before the mailer and handed to it as the
      // `onEvent` sink, so every lifecycle event a send produces is dispatched
      // through the ONE source registered under CAPABILITIES.MAIL_EVENTS. The
      // logger capability (optional, ordered before this plugin) is captured
      // here; a failing listener is then reported through it at `warn`. The
      // runtime supplies the clock and timers its limits run on.
      const eventSource = new MailEventSource(ctx.runtime, ctx.logger, eventOptions);
      ctx.services.register<IMailEventSource>(CAPABILITIES.MAIL_EVENTS, eventSource);
      // Drain before the kernel waits on in-flight requests, then again for
      // events those requests emitted before services are closed.
      ctx.lifecycle.onStopping(() => eventSource.drain());
      ctx.lifecycle.onShutdown(() => eventSource.drain(true));
      // The runtime's clock and timers reach the service, which is where the
      // reachability probe is cached and bounded: this indicator and every
      // email channel in `notification-plugin` ask the same question, and the
      // cache has to sit where they meet or each caller hits the transport.
      const service = new MailService(provider, engine, {
        ...buildServiceOptions(defaultFrom),
        ...(interceptors === undefined ? {} : { interceptors }),
        onEvent: (event) => eventSource.dispatch(event),
        probeTiming: resolveProbeTiming(ctx.runtime),
        ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
      });
      ctx.services.register<IMailer>(CAPABILITIES.MAIL, service);

      ctx.logger?.debug('MailPlugin registered', { provider: providerType });

      // M70c: reports BOTH signals. `isReady()` is lifecycle (never started /
      // shut down → `down`); `isHealthy()` is reachability (the mail backend
      // answers right now). A ready-but-unreachable provider is `down` with
      // `data.reachable: false`. A provider that cannot probe (smtp/SES client
      // without the optional member) is `up` with `data.reachable: 'unknown'`.
      //
      // Reachability is read through the SERVICE, not past it to the provider.
      // `IMailer.isHealthy` is now public, so a holder of the capability —
      // `notification-plugin`'s email channel — asks the same question this
      // indicator does; routing both through `MailService.isHealthy` is what
      // stops the two answers drifting.
      const mailIndicator = async (): Promise<HealthCheckResult> => {
        if (!provider.isReady()) {
          return { status: 'down', data: { provider: providerType, reachable: false } };
        }
        const reachable = await service.isHealthy();
        if (reachable === undefined) {
          return { status: 'up', data: { provider: providerType, reachable: 'unknown' } };
        }
        if (reachable === false) {
          return { status: 'down', data: { provider: providerType, reachable: false } };
        }
        return { status: 'up', data: { provider: providerType, reachable: true } };
      };
      // A shared mail outage remains visible in /health without withdrawing
      // every serving replica. Applications can explicitly include mail again.
      ctx.health.register(CAPABILITIES.MAIL, mailIndicator, { readiness: false });

      ctx.lifecycle.onClose(async () => {
        await provider.disconnect();
      });
    },
  };
}

/**
 * Resolves the view engine the component-template arm renders through, or
 * `undefined` when no configured template needs one.
 *
 * Only the registry is consulted, deliberately. An engine supplied solely as
 * an `@Injectable({ token: CAPABILITIES.VIEW })` under `DiPlugin` lands in
 * `ctx.container` during `DecoratorPlugin`'s own `register()`, and nothing
 * orders that before this plugin: `DecoratorPlugin` is `PLUGIN_PRIORITY.LOW`,
 * so under the default composition it registers AFTER this one, and no edge
 * guarantees otherwise. Such an engine is therefore refused rather than found
 * by luck; register a plugin that provides the token instead. An application
 * with only string templates performs no lookup at all, so it needs no view
 * plugin.
 *
 * @param ctx - The plugin context
 * @param templates - The configured template map
 * @returns The engine, or `undefined` when no component template is configured
 *   or no provider is registered (the constructor then refuses by name)
 */
function resolveViewEngine(
  ctx: IPluginContext,
  templates: Readonly<Record<string, MailTemplate>> | undefined,
): IViewEngine | undefined {
  const needsEngine = Object.values(templates ?? {}).some(isComponentTemplate);
  if (!needsEngine || !ctx.services.has(CAPABILITIES.VIEW)) {
    return undefined;
  }
  return ctx.services.get<IViewEngine>(CAPABILITIES.VIEW);
}

/** Builds {@linkcode LogProvider} options, threading `ctx.logger` and `sink`. */
function buildLogOptions(options: LogMailProviderOptions, ctx: IPluginContext): LogProviderOptions {
  const result: LogProviderOptions = {};
  if (ctx.logger !== undefined) {
    result.logger = ctx.logger;
  }
  if (options.sink !== undefined) {
    result.sink = options.sink;
  }
  return result;
}

/** Builds {@linkcode MailService} options without assigning `undefined`. */
function buildServiceOptions(defaultFrom?: string): { defaultFrom?: string } {
  const result: { defaultFrom?: string } = {};
  if (defaultFrom !== undefined) {
    result.defaultFrom = defaultFrom;
  }
  return result;
}
