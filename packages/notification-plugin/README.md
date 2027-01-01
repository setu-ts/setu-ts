# @setu-ts/notification-plugin

Multi-channel notifications — email, SMS, push, Slack, and a store channel with a read-side inbox.
Registers an `INotifier` under `CAPABILITIES.NOTIFICATION` (`'notification'`), and with a store
channel an `INotificationInbox` under `CAPABILITIES.NOTIFICATION_INBOX` (`'notification-inbox'`).

Two layers: **channels** own address extraction and payload shaping, **providers** own transport.
Every provider speaks web-standard `fetch` through one injectable `INotificationHttp` seam, so there
is no `npm:` import anywhere and all channels are Workers-portable.

## Installation

```typescript
import { NotificationPlugin } from '@setu-ts/notification-plugin';
```

## Usage

```typescript
import { NotificationPlugin } from '@setu-ts/notification-plugin';
import { CAPABILITIES, type INotifier } from '@setu-ts/common';

app.register(
  NotificationPlugin({
    channels: {
      email: { provider: 'mail' },
      sms: {
        provider: 'twilio',
        options: { accountSid: '…', authToken: '…', from: '+15550100' },
      },
      slack: { provider: 'slack', options: { webhookUrl: 'https://hooks.slack.com/…' } },
    },
  }),
);

const notifier = app.services.get<INotifier>(CAPABILITIES.NOTIFICATION);

await notifier.send({
  channels: ['email', 'sms', 'slack'],
  to: { email: 'ada@example.com', phone: '+15550123' },
  subject: 'Deploy finished',
  body: 'Build 412 is live.',
});
```

## Options

`NotificationPluginOptions` takes one option:

| Option     | Type          | Default | Description                                           |
| ---------- | ------------- | ------- | ----------------------------------------------------- |
| `channels` | `ChannelsMap` | —       | Channel definitions keyed by dispatch name. Required. |

Each entry is a `ChannelConfig`, a union discriminated on `provider`, so a missing credential is a
compile error rather than a startup throw. Configuring `email` without a registered `mail`
capability throws during `register()`. See [Channels](#channels) for what each one reads.

## Channels

| Channel | Reads from `to` | Transport                                       |
| ------- | --------------- | ----------------------------------------------- |
| `email` | `to.email`      | the `IMailer` resolved from `CAPABILITIES.MAIL` |
| `sms`   | `to.phone`      | `TwilioProvider`                                |
| `push`  | `to.token`      | `FcmProvider` (`subject` becomes the title)     |
| `slack` | `to.channel` *  | `SlackProvider` (incoming webhook)              |
| `store` | `to.user`       | an `INotificationStore` — see below             |

\* optional.

What each channel sends:

| Channel | `subject`                                          | Sender                                            |
| ------- | -------------------------------------------------- | ------------------------------------------------- |
| `email` | the subject line                                   | `from.email`, else `MailPlugin`'s `defaults.from` |
| `sms`   | not sent: SMS has no subject, only `body` goes out | the configured `options.from`                     |
| `push`  | the title                                          | —                                                 |
| `slack` | a bold first line                                  | —                                                 |
| `store` | stored beside `body`                               | —                                                 |

Notification email sends plain text only; use `@setu-ts/mail-plugin` directly for templates or
attachments.

`from.email` is exactly one address: `shop@example.com`, `Shop <shop@example.com>`, or
`"Doe, Jane" <jane@example.com>`. Put a name that contains any of `( ) < > [ ] : ; @ \ , "` in
quotes. Anything else fails the email channel before it reaches the mailer: a second address, an
empty value, an address over 254 characters, a misplaced dot, an invisible character in the address,
a control character or a line separator. Write a domain that needs an invisible character, as some
Persian ones do, in its `xn--` form. With SendGrid give the address alone: `MailPlugin` puts the
whole sender in SendGrid's address field. To send from several addresses, call `mailer.send`
yourself, which takes `from` as given.

## Store channel and inbox

A `{ provider: 'store', store }` channel keeps each notification as a row for `to.user` instead of
sending it anywhere: `send` inserts `{ recipient: to.user, subject?, body, data? }`, where `data` is
the message's `metadata` when it is JSON (anything else is a `TypeError` naming the path). The
plugin then registers `NotificationInboxService` under `CAPABILITIES.NOTIFICATION_INBOX` — the read
side: `list`, `countUnread`, `markRead`, `markAllRead` and `delete`, every call scoped to its
recipient, and an id belonging to someone else ignored, never read, changed or deleted. A recipient
that is not a non-empty string is refused with `TypeError` before the store is called, and both
shipped stores refuse it too. `markRead` and `delete` take `ids` as a list of strings.

`store` is an `INotificationStore` instance — `MemoryNotificationStore`, shipped for development and
tests — or a `RegistryFactory` the plugin resolves in `onInit`, so it may sit over a database
(`createDatabaseNotificationStore`, `@setu-ts/database-plugin`). A factory store is not ready before
`onInit`: an inbox call made before it rejects with `NotificationStoreNotReadyError`, and a send
fails the store channel with it (`send` rejects with an `AggregateError` whose member for that
channel carries it as `cause`; `sendSettled` reports the channel's error serialized, with
`name: 'NotificationStoreNotReadyError'`). One store channel per plugin — a second is refused when
`NotificationPlugin(...)` is called, naming both.

```typescript
import { NotificationPlugin } from '@setu-ts/notification-plugin';
import { MemoryNotificationStore } from '@setu-ts/notification-plugin';
import { CAPABILITIES, type INotificationInbox, type INotifier } from '@setu-ts/common';

app.register(
  NotificationPlugin({
    channels: {
      inbox: {
        provider: 'store',
        store: (services) => new MemoryNotificationStore(services.get(CAPABILITIES.RUNTIME)),
      },
    },
  }),
);

const notifier = app.services.get<INotifier>(CAPABILITIES.NOTIFICATION);
await notifier.send({
  channels: ['inbox'],
  to: { user: 'user-1' },
  subject: 'Deploy finished',
  body: 'Build 412 is live.',
  metadata: { build: 412 },
});

// The recipient comes from the authenticated principal — never from request
// input — with the tenant id in it in a multi-tenant app.
const inbox = app.services.get<INotificationInbox>(CAPABILITIES.NOTIFICATION_INBOX);
const page = await inbox.list('user-1', { unreadOnly: true, limit: 50 });
await inbox.markRead('user-1', page.items.map((notification) => notification.id));
const unread = await inbox.countUnread('user-1');
```

`list` pages by descending `createdAt`. The memory store breaks ties in reverse insertion order. The
database store breaks ties by descending `id`. `limit` is a whole number from 1 to 100 (default 20,
`RangeError` above it, checked before any store is called). `nextCursor` is an opaque cursor bound
to its recipient — a cursor from another recipient, or a malformed one, is refused with `RangeError`
— and is absent on the last page. Both stores bind it through an unkeyed SHA-256 digest of the
recipient: the digest does not reveal the recipient, but whoever holds the cursor can test a guessed
recipient against it. `markRead` counts only the rows it changed; `markAllRead` marks the
recipient's unread rows. Retention is the application's: the store never deletes a row on its own —
use `delete`, or your own sweep.

On `slack` a non-empty `subject` leads the posted text in bold (`*subject*`, then the body on the
next line); the subject is escaped (`&`, `<`, `>`), so it cannot mention a channel. The body is
posted as given. The Slack wire shape is proved against an in-test capture server only; no live
Slack workspace was used.

## Time bound

`twilio`, `fcm` and `slack` take `options.requestTimeoutMs` (default `15000`, `0` for none), a bound
on one whole send, FCM's token refresh included. An expired send, or a connection lost after the
message was posted, fails with `BackendOutcomeUnknownError`: the message may have gone out, so retry
with care. A refused connection, or a bound that ended before the message was posted, fails with
`BackendUnavailableError`. Neither error, nor its cause, carries the request URL, because a Slack
webhook URL is a secret. The bound aborts the `signal` an injected `http` receives as the optional
fourth argument of `post`, and holds even when `http` ignores it.

`sendSettled` reports these errors per channel. `send` throws an `AggregateError`; with
`errorHandler` from `@setu-ts/exceptions`, a route that does not catch it answers:

| Channels                                                                                                                          | Answer       |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| every one failed with `BackendUnavailableError`                                                                                   | `503`        |
| only outages failed, and one succeeded or failed with `BackendOutcomeUnknownError`                                                | `504`        |
| any other failure, such as a missing address, an error answer from Twilio, FCM or Slack, or a database error in a `store` channel | masked `500` |

A `503` means the notification was not sent; a `504` means it may have been, on some channels. The
email channel follows the mail plugin's own table, where a temporary refusal by the provider (`429`,
`503` or an SMTP `4xx`) also counts as an outage. Neither body names a channel or an error. To
answer differently, or to retry only the channels that failed, use `sendSettled`.

## Semantics

- **`send` checks the channel names first.** A name that is not configured rejects with an error
  that lists the unknown and the configured names, and nothing is sent. `sendSettled` sends on the
  others and reports the unknown one as failed.
- `to.email` is one address, alone or as `"Name" <address>`.
- **`send` fans out with `Promise.allSettled`** — one failing channel never aborts the others.
  Failures surface together as an `AggregateError` whose `errors` are coerced to `Error`.
- `channels` is a list of strings. `sendSettled` rejects when `channels` is not a list of strings; a
  failed channel is reported in its result.
- **`ChannelConfig` is a union discriminated on `provider`**, so a missing credential is a **compile
  error**, not a startup throw.
- Configuring `email` without a `mail` capability registered **throws during `register`** — fail
  fast, ordered via `optionalDependencies: ['mail']`.

## Health

Registers a `notification` health indicator reporting `{ channels, reachable }`, where `reachable`
maps each configured channel name to `true`, `false`, or `'unknown'`. One channel that was CONTACTED
and did not answer takes the indicator `down`.

| Channel  | Probe                                       | Reports                  |
| -------- | ------------------------------------------- | ------------------------ |
| `mail`   | the resolved `IMailer`'s own `isHealthy?()` | `true`/`false`/`unknown` |
| `twilio` | none                                        | `'unknown'`              |
| `fcm`    | none                                        | `'unknown'`              |
| `slack`  | none                                        | `'unknown'`              |
| `store`  | none                                        | `'unknown'`              |

`'unknown'` for the send-only transports is the honest answer rather than a gap: a health probe may
not deliver a notification to a real person, and none of them offers a side-effect-free alternative
this plugin can reach. A Slack incoming webhook has no read endpoint at all; Twilio and FCM have
one, but reaching it needs a GET that the `INotificationHttp` seam does not expose. Crucially,
`'unknown'` never reads as healthy, where the hardcoded `up` this replaced did.

Probes are cached for 5 s and bounded at 2 s on the runtime's own clock and timers.

**Readiness.** The indicator is registered **outside readiness** by default, as `mail` is: every
channel addresses a dependency all replicas share (the mail server, the SMS provider, the push
gateway), so taking every replica out of the load balancer cannot fix the outage. `/health` still
reports it, and `/ready` no longer fails when a channel is down. An application whose traffic must
stop when notifications cannot be sent opts back in:
`HealthPlugin({ readiness: { include: ['notification'] } })`.

## Push (FCM HTTP v1)

`FcmProvider` speaks **FCM HTTP v1**, authenticating with a short-lived OAuth2 token minted from a
service account — it signs an RS256 JWT assertion with `runtime.subtle` (no npm dependency, works on
Workers) and caches the token until shortly before it expires.

```typescript
import { NotificationPlugin } from '@setu-ts/notification-plugin';

app.register(
  NotificationPlugin({
    channels: {
      push: {
        provider: 'fcm',
        options: {
          projectId: config.get('FCM_PROJECT_ID'),
          clientEmail: config.get('FCM_CLIENT_EMAIL'),
          privateKey: config.get('FCM_PRIVATE_KEY'), // PEM PKCS#8 from the service-account JSON
        },
      },
    },
  }),
);
```

The three fields come from the service-account JSON you download from the Firebase console
(`project_id`, `client_email`, `private_key`). Because the default signer needs Web Crypto and the
wall clock, a `push` channel configured this way requires `RuntimePlugin` and throws during
`register` without it.

`privateKey` is read while the application starts: a value that is not a PKCS#8 RSA key of at least
2048 bits stops the start. Line breaks may be typed as `\n`, as in the JSON file. An application
that builds `FcmProvider` itself calls `await provider.checkKey()` (since 0.15.0) for the same
check; it sends nothing.

To source tokens elsewhere — a GCP metadata server, or a broker that holds the key outside the
application — supply a `tokenSource` implementing `FcmTokenSource`; the credential fields are then
unused, though a `clientEmail` you pass must still be non-empty text, and the runtime requirement
does not apply.

## Exports

| Export                           | Kind      |
| -------------------------------- | --------- |
| `createChannel`                  | function  |
| `createDefaultNotificationHttp`  | function  |
| `createProvider`                 | function  |
| `NotificationPlugin`             | function  |
| `EmailChannel`                   | class     |
| `FcmProvider`                    | class     |
| `MemoryNotificationStore`        | class     |
| `NotificationInboxService`       | class     |
| `NotificationService`            | class     |
| `NotificationStoreNotReadyError` | class     |
| `PushChannel`                    | class     |
| `SlackChannel`                   | class     |
| `SlackProvider`                  | class     |
| `SmsChannel`                     | class     |
| `StoreChannel`                   | class     |
| `TwilioProvider`                 | class     |
| `FcmChannelConfig`               | interface |
| `FcmProviderOptions`             | interface |
| `FcmTokenSource`                 | interface |
| `INotificationHttp`              | interface |
| `INotificationStore`             | interface |
| `INotifier`                      | interface |
| `MailChannelConfig`              | interface |
| `NotificationHttpResponse`       | interface |
| `NotificationListOptions`        | interface |
| `NotificationMessage`            | interface |
| `NotificationPage`               | interface |
| `NotificationPluginOptions`      | interface |
| `PushMessage`                    | interface |
| `PushTransport`                  | interface |
| `SlackChannelConfig`             | interface |
| `SlackMessage`                   | interface |
| `SlackProviderOptions`           | interface |
| `SlackTransport`                 | interface |
| `SmsMessage`                     | interface |
| `SmsTransport`                   | interface |
| `StoreChannelConfig`             | interface |
| `StoredNotification`             | interface |
| `TwilioChannelConfig`            | interface |
| `TwilioProviderOptions`          | interface |
| `ChannelConfig`                  | type      |
| `ChannelsMap`                    | type      |
| `INotificationInbox`             | type      |
| `NotificationTransport`          | type      |
| `ProviderType`                   | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#notifications-setu-tsnotification-plugin).
