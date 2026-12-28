import { deadlineRangeError, optionChecks } from '@setu-ts/common';
import type { INotificationStore } from '@setu-ts/common';
import type {
  FcmTokenSource,
  INotificationHttp,
  ProviderType as ChannelProviderType,
} from './interfaces/index.ts';

/** Reads this package's option values. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('notification-plugin');

/** The provider names a channel entry may use. @since 0.15.0 */
export const CHANNEL_PROVIDERS: readonly ChannelProviderType[] = [
  'mail',
  'twilio',
  'fcm',
  'slack',
  'store',
] as const;

/** The methods of {@linkcode INotificationStore} a store object must provide. @since 0.15.0 */
export const STORE_METHODS: readonly (keyof INotificationStore)[] = [
  'insert',
  'list',
  'countUnread',
  'markRead',
  'markAllRead',
  'delete',
] as const;

/** Input shape for {@linkcode readTwilioOptions}, before checking. @since 0.15.0 */
interface TwilioOptionInput {
  readonly accountSid?: unknown;
  readonly authToken?: unknown;
  readonly from?: unknown;
  readonly http?: unknown;
  readonly requestTimeoutMs?: unknown;
}

/** Input shape for {@linkcode readSlackOptions}, before checking. @since 0.15.0 */
interface SlackOptionInput {
  readonly webhookUrl?: unknown;
  readonly http?: unknown;
  readonly requestTimeoutMs?: unknown;
}

/** Input shape for {@linkcode readFcmOptions}, before checking. @since 0.15.0 */
interface FcmOptionInput {
  readonly projectId?: unknown;
  readonly clientEmail?: unknown;
  readonly tokenSource?: unknown;
  readonly http?: unknown;
  readonly requestTimeoutMs?: unknown;
}

/** Input shape for {@linkcode readChannel}, before checking. @since 0.15.0 */
interface ChannelEntryInput {
  readonly provider?: unknown;
  readonly options?: unknown;
  readonly store?: unknown;
}

/**
 * Checks an `http` seam: an object whose `post` is a function. The supplied
 * object is not copied, so `post` keeps its receiver when it is called on it.
 *
 * @param value - The `http` value, or `undefined` when left out
 * @param name - Its place, such as `http` or `channels.sms.options.http`
 * @throws {TypeError} If `http` is present but is not an object with a `post` function
 * @since 0.15.0
 */
function readHttp(value: unknown, name: string): void {
  const http = checks.object<INotificationHttp>(
    name,
    value as INotificationHttp | null | undefined,
  );
  if (http === undefined) return;
  checks.required.func(`${name}.post`, http.post);
}

/** Checks `requestTimeoutMs` by the rule the provider applies: `0` is legal, and so is a fraction. */
function checkRequestTimeoutMs(value: unknown, name: string): void {
  if (value === undefined) return;
  const refusal = deadlineRangeError(name, value as number);
  if (refusal !== null) throw refusal;
}

/**
 * Checks a `tokenSource`: an object whose `getAccessToken` is a function.
 * The supplied object is not copied, so its method keeps its receiver.
 *
 * @param value - The `tokenSource` value, or `undefined` when left out
 * @param name - Its place, such as `tokenSource` or `channels.push.options.tokenSource`
 * @throws {TypeError} If `tokenSource` is present but is not an object with a `getAccessToken` function
 * @since 0.15.0
 */
function readTokenSource(value: unknown, name: string): void {
  const source = checks.object<FcmTokenSource>(name, value as FcmTokenSource | null | undefined);
  if (source === undefined) return;
  checks.required.func(`${name}.getAccessToken`, source.getAccessToken);
}

/**
 * Checks a `store`: a factory function, or an object providing every method
 * of {@linkcode INotificationStore}. The value a factory returns is checked
 * the same way when it is resolved.
 *
 * @param value - The `store` value
 * @param name - Its place, such as `store` or `channels.inbox.store`
 * @throws {TypeError} If `store` is neither a function nor an object with every store method
 * @since 0.15.0
 */
export function readStore(value: unknown, name: string): void {
  if (typeof value === 'function') return;
  const store = checks.required.object<INotificationStore>(
    name,
    value as INotificationStore | null | undefined,
  );
  for (const method of STORE_METHODS) {
    checks.required.func(`${name}.${method}`, store[method]);
  }
}

/**
 * Checks Twilio options. A required text left out (`undefined`) is not
 * refused here: the provider refuses it with its own message. Present values
 * must be clean text.
 *
 * @param value - The Twilio options, or a `TwilioProvider` constructor argument
 * @param prefix - The place of the options, such as `channels.sms.options.`, or `''` for a constructor
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readTwilioOptions(value: unknown, prefix: string): void {
  const options = checks.required.object<TwilioOptionInput>(
    prefix === '' ? 'options' : prefix.slice(0, -1),
    value as TwilioOptionInput | null | undefined,
  );
  checks.text(`${prefix}accountSid`, options.accountSid);
  checks.text(`${prefix}authToken`, options.authToken);
  checks.text(`${prefix}from`, options.from);
  readHttp(options.http, `${prefix}http`);
  checkRequestTimeoutMs(options.requestTimeoutMs, `${prefix}requestTimeoutMs`);
}

/**
 * Checks Slack options. A `webhookUrl` left out (`undefined`) is not refused
 * here: the provider refuses it with its own message. A present value must be
 * clean text.
 *
 * @param value - The Slack options, or a `SlackProvider` constructor argument
 * @param prefix - The place of the options, such as `channels.slack.options.`, or `''` for a constructor
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readSlackOptions(value: unknown, prefix: string): void {
  const options = checks.required.object<SlackOptionInput>(
    prefix === '' ? 'options' : prefix.slice(0, -1),
    value as SlackOptionInput | null | undefined,
  );
  checks.text(`${prefix}webhookUrl`, options.webhookUrl);
  readHttp(options.http, `${prefix}http`);
  checkRequestTimeoutMs(options.requestTimeoutMs, `${prefix}requestTimeoutMs`);
}

/**
 * Checks FCM options. A `projectId` or `clientEmail` left out (`undefined`)
 * is not refused here: the provider refuses a missing one with its own
 * message. `privateKey` and `runtime` are not checked here. Present text
 * values must be clean text.
 *
 * @param value - The FCM options, or an `FcmProvider` constructor argument
 * @param prefix - The place of the options, such as `channels.push.options.`, or `''` for a constructor
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readFcmOptions(value: unknown, prefix: string): void {
  const options = checks.required.object<FcmOptionInput>(
    prefix === '' ? 'options' : prefix.slice(0, -1),
    value as FcmOptionInput | null | undefined,
  );
  checks.text(`${prefix}projectId`, options.projectId);
  checks.text(`${prefix}clientEmail`, options.clientEmail);
  readTokenSource(options.tokenSource, `${prefix}tokenSource`);
  readHttp(options.http, `${prefix}http`);
  checkRequestTimeoutMs(options.requestTimeoutMs, `${prefix}requestTimeoutMs`);
}

/** How the entry of each provider is read; a new provider has to add its reader. */
const CHANNEL_READERS: Readonly<
  Record<(typeof CHANNEL_PROVIDERS)[number], (entry: ChannelEntryInput, name: string) => void>
> = {
  mail: () => {},
  twilio: (entry, name) => readTwilioOptions(entry.options, `${name}.options.`),
  fcm: (entry, name) => readFcmOptions(entry.options, `${name}.options.`),
  slack: (entry, name) => readSlackOptions(entry.options, `${name}.options.`),
  store: (entry, name) => readStore(entry.store, `${name}.store`),
};

/**
 * Checks one channel entry of a plugin's `channels` record: the entry is an
 * object, its `provider` is one of the known providers, and its options go
 * through the reader for that provider.
 *
 * @param name - The channel's dispatch name
 * @param value - The channel entry
 * @throws {TypeError | RangeError} If the entry, its provider, or its options are malformed
 * @since 0.15.0
 */
export function readChannel(name: string, value: unknown): void {
  const entry = checks.required.object<ChannelEntryInput>(
    `channels.${name}`,
    value as ChannelEntryInput | null | undefined,
  );
  const provider = checks.required.oneOf(
    `channels.${name}.provider`,
    entry.provider,
    CHANNEL_PROVIDERS,
  );
  CHANNEL_READERS[provider](entry, `channels.${name}`);
}
