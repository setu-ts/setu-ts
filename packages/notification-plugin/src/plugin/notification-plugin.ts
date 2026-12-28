/**
 * `NotificationPlugin` — registers an `INotifier` under `CAPABILITIES.NOTIFICATION`.
 *
 * @module
 */

import type {
  HealthCheckResult,
  IMailer,
  INotificationInbox,
  INotificationStore,
  INotifier,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCachedProbe,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
  resolveRegistryEntry,
} from '@setu-ts/common';
import type {
  ChannelConfig,
  ChannelsMap,
  FcmChannelConfig,
  MailChannelConfig,
  NotificationChannel,
  NotificationPluginOptions,
  NotificationTransport,
  PushTransport,
  SlackChannelConfig,
  SlackTransport,
  SmsTransport,
  StoreChannelConfig,
  TwilioChannelConfig,
} from '../interfaces/index.ts';
import { NotificationService } from '../services/notification-service.ts';
import { EmailChannel } from '../channels/email-channel.ts';
import { SmsChannel } from '../channels/sms-channel.ts';
import { PushChannel } from '../channels/push-channel.ts';
import { SlackChannel } from '../channels/slack-channel.ts';
import { StoreChannel } from '../channels/store-channel.ts';
import { NotificationInboxService } from '../services/notification-inbox-service.ts';
import { DeferredNotificationStore } from '../stores/deferred-notification-store.ts';
import { TwilioProvider } from '../providers/twilio-provider.ts';
import { FcmProvider } from '../providers/fcm-provider.ts';
import { SlackProvider } from '../providers/slack-provider.ts';
import { checks, readChannel, readStore } from '../option-checks.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'notification-plugin';

/**
 * Creates the plugin factory.
 *
 * Registers an {@linkcode INotifier} under `CAPABILITIES.NOTIFICATION` backed by the
 * configured channels and providers.
 *
 * With a `{ provider: 'store', store }` channel it also provides
 * `CAPABILITIES.NOTIFICATION_INBOX`, registering a `NotificationInboxService`
 * over the same store. A `RegistryFactory` store is resolved in `onInit`, and
 * the plugin then lists `CAPABILITIES.DATABASE` among its optional
 * dependencies. Until then an inbox call rejects with
 * `NotificationStoreNotReadyError`, and a send to the store channel fails
 * that channel with it: `send` rejects with an `AggregateError` whose member
 * for the channel carries it as `cause`, and `sendSettled` reports the
 * channel's error serialized, with `name: 'NotificationStoreNotReadyError'`.
 *
 * @example
 * ```typescript
 * import { NotificationPlugin } from '@setu-ts/notification-plugin';
 *
 * app.register(NotificationPlugin({
 *   channels: {
 *     email: { provider: 'mail' },
 *     sms: {
 *       provider: 'twilio',
 *       options: { accountSid: '…', authToken: '…', from: '+1234' },
 *     },
 *     slack: { provider: 'slack', options: { webhookUrl: 'https://hooks.slack.com/…' } },
 *   },
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError | RangeError} If `options`, `channels`, a channel entry,
 *   its provider, or its options are malformed
 * @throws {Error} If more than one channel uses `provider: 'store'`; the
 *   message names both channels
 * @since 0.1.0
 */
export function NotificationPlugin(options: NotificationPluginOptions): IPlugin {
  const checked = checks.required.object<NotificationPluginOptions>('options', options);
  const channels: ChannelsMap = checks.required.record<ChannelConfig>(
    'channels',
    checked.channels as Readonly<Record<string, ChannelConfig>> | null | undefined,
  );
  for (const [name, entry] of Object.entries(channels)) {
    readChannel(name, entry);
  }
  const storeChannel = findStoreChannel(channels);
  const factoryStore =
    storeChannel !== undefined && typeof storeChannel.config.store === 'function';

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: [CAPABILITIES.MAIL, ...(factoryStore ? [CAPABILITIES.DATABASE] : [])],
    provides: [
      CAPABILITIES.NOTIFICATION,
      ...(storeChannel === undefined ? [] : [CAPABILITIES.NOTIFICATION_INBOX]),
    ],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void {
      const channelMap = new Map<string, NotificationChannel>();
      // The store channel and the inbox share one slot, so a factory store
      // resolved in `onInit` reaches both.
      const slot =
        storeChannel === undefined
          ? undefined
          : { ...storeChannel, store: new DeferredNotificationStore() };

      for (const [name, config] of Object.entries(channels)) {
        channelMap.set(
          name,
          slot !== undefined && name === slot.name
            ? new StoreChannel(name, slot.store)
            : createChannel(name, config, ctx),
        );
      }

      const service = new NotificationService(channelMap);
      ctx.services.register<INotifier>(CAPABILITIES.NOTIFICATION, service);

      if (slot !== undefined) {
        registerInbox(ctx, slot.store, slot);
      }

      // H-70c-4: this indicator hardcoded `status: 'up'` beside a live channel
      // list, so a configured channel whose transport was down was invisible.
      // It now reports each channel's reachability, and a channel that was
      // CONTACTED and did not answer takes the whole indicator `down`.
      //
      // Most channels report `'unknown'`, and that is the honest answer rather
      // than a gap: a probe may not deliver a notification, and this package's
      // send-only transports expose no alternative — see
      // `NotificationChannel.isHealthy`. `'unknown'` never reads as healthy,
      // which is the whole point of carrying it instead of assuming `true`.
      const probes = buildChannelProbes(channelMap, ctx);

      // M131a V11-11: out of readiness by default. Every notification channel
      // addresses a dependency every replica shares (the mail server, the SMS
      // provider, the push gateway), so draining all replicas cannot fix an
      // outage — the M119b rule that puts `mail` out of readiness (M119b)
      // applies to the whole indicator, not only the mail channel. An
      // application that wants a channel to gate traffic opts in through the
      // health plugin's per-indicator override:
      // `HealthPlugin({ readiness: { include: ['notification'] } })`.
      ctx.health.register(
        'notification',
        async (): Promise<HealthCheckResult> => {
          const reachability: Record<string, boolean | 'unknown'> = {};
          let anyUnreachable = false;

          // CONCURRENTLY, and that is a correctness requirement rather than a
          // speed one. Each probe may consume its full `PROBE_TIMEOUT_MS`, and
          // `HealthPluginOptions.indicatorTimeoutMs` defaults to 5000 (M90b),
          // so awaiting them one after another means three stalled channels —
          // an ordinary configuration, since channel names are arbitrary and
          // several may address the same transport — blow the indicator's own
          // deadline. The whole indicator would then be replaced by a generic
          // `{ reason: 'timeout' }`, discarding the per-channel evidence this
          // payload exists to carry. Started together, total latency is bounded
          // by ONE probe timeout however many channels there are.
          const names = Array.from(channelMap.keys());
          const outcomes = await Promise.all(
            names.map((name) => {
              const probe = probes.get(name);
              return probe === undefined ? Promise.resolve(undefined) : probe();
            }),
          );

          // Assembled in channel-map order, so the payload's key order does not
          // depend on which probe settled first.
          names.forEach((name, index) => {
            const reachable = outcomes[index];
            reachability[name] = reachable ?? 'unknown';
            if (reachable === false) {
              anyUnreachable = true;
            }
          });

          return {
            status: anyUnreachable ? 'down' : 'up',
            data: { channels: Array.from(channelMap.keys()), reachable: reachability },
          };
        },
        { readiness: false },
      );
    },
  };
}

/** The one store channel of a plugin, by name. */
interface NamedStoreChannel {
  readonly name: string;
  readonly config: StoreChannelConfig;
}

/**
 * Finds the store channel, refusing a second one.
 *
 * @param channels - The configured channels
 * @returns The store channel, or `undefined` when there is none
 * @throws {Error} If two channels use `provider: 'store'`; names both
 */
function findStoreChannel(channels: ChannelsMap): NamedStoreChannel | undefined {
  let found: NamedStoreChannel | undefined;
  for (const [name, config] of Object.entries(channels)) {
    if (config.provider !== 'store') continue;
    if (found !== undefined) {
      throw new Error(
        `NotificationPlugin accepts one store channel, but "${found.name}" and "${name}" both use provider 'store'`,
      );
    }
    found = { name, config };
  }
  return found;
}

/**
 * Registers the inbox over the store slot and fills the slot: now for an
 * instance, in `onInit` for a `RegistryFactory`.
 *
 * @param ctx - The plugin context
 * @param store - The slot the store channel and the inbox share
 * @param channel - The store channel
 */
function registerInbox(
  ctx: IPluginContext,
  store: DeferredNotificationStore,
  channel: NamedStoreChannel,
): void {
  ctx.services.register<INotificationInbox>(
    CAPABILITIES.NOTIFICATION_INBOX,
    new NotificationInboxService(store),
  );
  const entry = channel.config.store;
  if (typeof entry !== 'function') {
    store.activate(entry);
    return;
  }
  ctx.lifecycle.onInit(() => {
    const resolved = resolveRegistryEntry<INotificationStore>(
      entry,
      ctx.services,
      `NotificationPlugin({ channels: { ${channel.name}: { store } } })`,
    );
    readStore(resolved, `channels.${channel.name}.store`);
    store.activate(resolved);
  });
}

/**
 * Builds one cached, bounded reachability probe per channel that offers one.
 *
 * Constructed once at registration, never per request: each probe coalesces
 * concurrent health callers into a single in-flight call, caches the outcome
 * for a TTL, and bounds the call with a timeout, so scraping `/health` can
 * never turn into transport load. The TTL runs on the runtime's monotonic
 * clock and the timeout on the runtime's timers, both injected — there is no
 * ambient-clock path.
 *
 * A channel with no `isHealthy` gets no entry, so the indicator reports it
 * `'unknown'` without calling anything.
 *
 * @param channels - The registered channels, by dispatch name
 * @param ctx - Plugin context, for runtime clock and timers
 * @returns Probes by channel name, omitting channels that cannot be probed
 * @since 0.6.0
 */
function buildChannelProbes(
  channels: ReadonlyMap<string, NotificationChannel>,
  ctx: IPluginContext,
): Map<string, () => Promise<boolean | undefined>> {
  const timing = resolveProbeTiming(ctx.runtime);
  const probes = new Map<string, () => Promise<boolean | undefined>>();

  for (const [name, channel] of channels) {
    const isHealthy = channel.isHealthy;
    if (typeof isHealthy !== 'function') {
      continue;
    }
    probes.set(
      name,
      createCachedProbe<boolean | undefined>({
        // Bound call: a channel's `isHealthy` reads its own transport, so it
        // must be invoked on its owner. Only an exact `true` counts as
        // reachable; `undefined` stays 'unknown', and anything else is
        // unreachable.
        probe: async () => {
          const answer = await isHealthy.call(channel);
          return answer === true ? true : answer === undefined ? undefined : false;
        },
        // A probe that times out or rejects means the transport was reached
        // for and did not answer — `false`, not `undefined`. `undefined` is
        // reserved for "the question could not be asked at all", which the
        // channel itself reports by resolving `undefined`.
        fallback: false,
        ttlMs: PROBE_TTL_MS,
        timeoutMs: PROBE_TIMEOUT_MS,
        hrtime: timing.hrtime,
        setTimer: timing.setTimer,
        clearTimer: timing.clearTimer,
      }),
    );
  }

  return probes;
}

/** Reachability outcome cache lifetime, in milliseconds. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout, in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Creates a `NotificationChannel` for the given channel entry.
 *
 * Resolves the transport via {@linkcode createProvider}, then wraps it in the
 * matching channel class (`EmailChannel`, `SmsChannel`, `PushChannel`,
 * `SlackChannel`, or `StoreChannel`). A `'store'` config's `RegistryFactory`
 * is resolved here, at once; `NotificationPlugin` itself defers it to `onInit`.
 *
 * @param name - The channel dispatch name
 * @param config - The channel configuration
 * @param ctx - The plugin context (required for `'mail'`, which resolves
 *   `IMailer`, and for a `'store'` config whose `store` is a `RegistryFactory`)
 * @returns The configured channel
 * @throws {Error} If the provider type is unsupported, `mail` is used without
 *   MailPlugin, or a factory store has no context or throws
 * @since 0.1.0
 */
export function createChannel(
  name: string,
  config: ChannelConfig,
  ctx?: IPluginContext,
): NotificationChannel {
  switch (config.provider) {
    case 'mail':
      return new EmailChannel(name, createProvider(config, ctx));
    case 'twilio':
      return new SmsChannel(name, createProvider(config, ctx));
    case 'fcm':
      return new PushChannel(name, createProvider(config, ctx));
    case 'slack':
      return new SlackChannel(name, createProvider(config, ctx));
    case 'store':
      return new StoreChannel(name, createProvider(config, ctx));
    default:
      // Unreachable for a type-checked config; guards JS callers and bad casts.
      throw new Error(
        `Unsupported notification provider: ${(config as ChannelConfig).provider as string}`,
      );
  }
}

/**
 * Creates the transport for a channel configuration.
 *
 * For `'mail'`, resolves `IMailer` from the context service registry. For
 * `'twilio'`, `'fcm'`, and `'slack'`, constructs the corresponding HTTP provider
 * from the config's `options`, which each provider validates. For `'store'`,
 * returns the `INotificationStore` instance, or calls its `RegistryFactory`
 * with the context's registry.
 *
 * The overloads bind each config arm to the transport port it produces, so a
 * caller never has to narrow or cast the result.
 *
 * @param config - The channel configuration
 * @param ctx - The plugin context, which resolves `IMailer` for `'mail'` and
 *   supplies the timers of the HTTP providers' `requestTimeoutMs`
 * @returns The transport for this configuration
 * @throws {Error} If the provider type is unsupported, required options are missing, `mail` is configured without MailPlugin, or a factory store has no context or throws
 * @since 0.1.0
 */
export function createProvider(config: MailChannelConfig, ctx?: IPluginContext): IMailer;
export function createProvider(config: TwilioChannelConfig, ctx?: IPluginContext): SmsTransport;
export function createProvider(config: FcmChannelConfig, ctx?: IPluginContext): PushTransport;
export function createProvider(config: SlackChannelConfig, ctx?: IPluginContext): SlackTransport;
export function createProvider(
  config: StoreChannelConfig,
  ctx?: IPluginContext,
): INotificationStore;
export function createProvider(config: ChannelConfig, ctx?: IPluginContext): NotificationTransport;
export function createProvider(config: ChannelConfig, ctx?: IPluginContext): NotificationTransport {
  const timing = ctx === undefined ? undefined : resolveProbeTiming(ctx.runtime);
  switch (config.provider) {
    case 'mail': {
      if (!ctx || !ctx.services.has(CAPABILITIES.MAIL)) {
        throw new Error(
          'Notification "email" channel requires the mail capability (CAPABILITIES.MAIL); register MailPlugin (M29) or remove the email channel',
        );
      }
      return ctx.services.get<IMailer>(CAPABILITIES.MAIL);
    }
    case 'twilio':
      return new TwilioProvider(config.options, timing);
    case 'fcm': {
      // A caller-supplied tokenSource carries its own credentials, so the
      // runtime is only needed for the default service-account signer.
      if (config.options.tokenSource === undefined) {
        if (!ctx || !ctx.services.has(CAPABILITIES.RUNTIME)) {
          throw new Error(
            'Notification "push" channel requires the runtime capability (CAPABILITIES.RUNTIME) to sign FCM service-account tokens; register RuntimePlugin, or supply an explicit "tokenSource"',
          );
        }
        const provider = new FcmProvider(
          {
            ...config.options,
            runtime: ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME),
          },
          timing,
        );
        // An unusable key stops the start, not the first notification.
        ctx.lifecycle.onInit(() => provider.checkKey());
        return provider;
      }
      return new FcmProvider(config.options, timing);
    }
    case 'slack':
      return new SlackProvider(config.options, timing);
    case 'store': {
      const entry = config.store;
      if (typeof entry !== 'function') return entry;
      if (!ctx) {
        throw new Error(
          'Notification store channel: a RegistryFactory store needs the plugin context to resolve it',
        );
      }
      const resolved = resolveRegistryEntry<INotificationStore>(
        entry,
        ctx.services,
        'notification store',
      );
      readStore(resolved, 'store');
      return resolved;
    }
    default:
      // Unreachable for a type-checked config; guards JS callers and bad casts.
      throw new Error(
        `Unsupported notification provider: ${(config as ChannelConfig).provider as string}`,
      );
  }
}
