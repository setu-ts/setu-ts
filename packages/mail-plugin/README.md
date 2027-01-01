# @setu-ts/mail-plugin

Transactional email. Registers `IMailer` under `CAPABILITIES.MAIL` and `IMailEventSource` under
`CAPABILITIES.MAIL_EVENTS`.

Four providers ship: `LogProvider` (zero-dependency default), `SmtpProvider` (over `nodemailer`),
`SesProvider` (AWS SESv2), and `SendGridProvider` (SendGrid v3 HTTP API over `fetch`, so it is
Workers-portable).

## Installation

```bash
npm install @setu-ts/mail-plugin
# SMTP only
npm install nodemailer
# SES only
npm install @aws-sdk/client-sesv2
```

`nodemailer` (SMTP) and `@aws-sdk/client-sesv2` (SES) are optional peer dependencies, loaded lazily
when that provider connects. A missing peer throws `OptionalDependencyUnavailableError`.

```typescript
import { MailPlugin } from '@setu-ts/mail-plugin';
```

## Usage

```typescript
import { MailPlugin } from '@setu-ts/mail-plugin';
import { CAPABILITIES, type IMailer } from '@setu-ts/common';

app.register(MailPlugin({
  provider: 'sendgrid',
  options: { apiKey: process.env.SENDGRID_API_KEY! },
  defaults: { from: 'no-reply@example.com' },
  templates: {
    welcome: { html: '<p>Hello {{ name }}</p>' },
  },
}));

const mailer = app.services.get<IMailer>(CAPABILITIES.MAIL);

await mailer.send({ to: 'ada@example.com', subject: 'Hi', text: 'Hello' });

await mailer.sendTemplate('welcome', { to: 'ada@example.com', subject: 'Welcome' }, {
  name: 'Ada',
});
```

A message needs at least one address in `to`, and a subject: its own, or the template's.

## Addresses, replies and extra headers

- One value is one address, alone or with a name: `ada@example.com` or
  `"Lovelace, Ada" <ada@example.com>`. For several people pass a list. This holds for `to`, `cc`,
  `bcc`, `from`, `replyTo` and `defaults.from`.
- `replyTo` takes one address or a list.
- `headers` adds headers to the message. The headers the message sets itself, such as `from`,
  `subject` and every `content-*`, are refused, and so is a value with a line break. SES also
  refuses a value that is not printable ASCII.
- `parseMailAddress` from `@setu-ts/common` splits a value into its address and name, and returns
  `undefined` for anything else.

```typescript
import type { IMailer } from '@setu-ts/common';

declare const mailer: IMailer;

await mailer.send({
  to: ['ada@example.com', '"Hopper, Grace" <grace@example.com>'],
  replyTo: 'support@example.com',
  subject: 'Your weekly summary',
  text: 'Hello',
  headers: {
    'List-Unsubscribe': '<https://example.com/unsubscribe/a1b2>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  },
});
```

## What a send returns

`send` and `sendTemplate` resolve with `{ messageId?, rejected }`:

- `messageId` is the id the provider gave the message, when it gives one.
- `rejected` lists the addresses the server refused while it took the message for the others,
  spelled as you gave them and without a name. A warning is logged too, without the addresses, and
  the `sent` event carries the list.
- When the server refuses every recipient, the send rejects.

Only SMTP can report a refused recipient at once. SES and SendGrid report a bad address later,
through their own bounce notices.

## Attachments

`attachments` takes in-memory files. `content` is a `Uint8Array`, or a string sent as UTF-8 text. A
`contentId` makes the attachment inline, for a `cid:` reference in `html`:

```typescript
import type { IMailer } from '@setu-ts/common';

declare const mailer: IMailer;
declare const invoicePdf: Uint8Array;
declare const logoPng: Uint8Array;

await mailer.send({
  to: 'ada@example.com',
  subject: 'Your invoice',
  html: '<img src="cid:logo"> <p>Your invoice is attached.</p>',
  attachments: [
    { filename: 'invoice.pdf', content: invoicePdf, contentType: 'application/pdf' },
    { filename: 'logo.png', content: logoPng, contentType: 'image/png', contentId: 'logo' },
  ],
});
```

`send` and `sendTemplate` both check every attachment before the provider runs, and refuse with a
`TypeError` that names the attachment's index and field, never its content:

- `filename`: 1–255 UTF-16 code units, well-formed, with no control character (C0, DEL and C1 —
  U+0000–U+001F and U+007F–U+009F — CR and LF included);
- `contentType`: a `type/subtype`, and not `message/*` or `multipart/*` in any letter case. A
  `text/*` type may carry `charset`, and `text/calendar` also `method`;
- `contentId`: 1–255 characters, each a letter, a digit or one of ``!#$%&'*+/=?^_`{|}~.@-``, so no
  angle brackets, whitespace, quotes or non-ASCII.

String content is sent as UTF-8. A `text/*` attachment made from a string says so (`charset=utf-8`),
and another `charset` is refused. Without `contentType`, a text type is taken from the file name.

For a calendar invitation, set `contentType: 'text/calendar; method=REQUEST'`. SendGrid cannot carry
the `method`, so it refuses such an attachment by name; use SMTP or SES.

An array-valued `to`, `cc`, `bcc` or `attachments` with a missing entry (a sparse array) is refused
with `TypeError: Mail <field> must be a list without holes` before any attachment is checked or the
provider runs. A `to` that is neither a string nor an array is refused with
`TypeError: Mail to must be a string or a list; received <kind>`, and a `cc` or `bcc` that is
present but not an array with `TypeError: Mail <field> must be a list; received <kind>`. An entry of
`to`, `cc` or `bcc` that is not a string (a `String` object, a nested array, a number) is refused
with `TypeError: Mail <field> entries must be strings; received <kind>`. A `from` that is not a
string once the default sender is applied is refused with
`TypeError: Mail from must be a string; received <kind>`, and a `subject` that is present but not a
string with `TypeError: Mail subject must be a string; received <kind>`; `html` and `text` likewise.
No refusal echoes the value. Each list is read once, after the interceptors run, into a frozen copy,
each attachment's fields are read once too, and the `from` that was checked is the one sent. The
provider message is built from those reads. The `sending`, `sent` and provider-failure `failed`
events carry one envelope built from the provider message, so a list or an attachment's fields
changed afterwards change neither, and a provider failure reports the envelope `sending` carried.
Attachment bytes (`Uint8Array` content) are passed through, not copied, so the envelope's `size` is
their length when the message is sent. A list with fewer entries than its `length` is refused before
any entry is copied.

SMTP, SES and SendGrid send the attachments; `LogProvider` logs each one's filename, type and size,
never the bytes. There is no framework size limit: the provider refuses an oversized message (SES at
40 MB, SendGrid at 30 MB, SMTP at the server's own limit). SES needs an `@aws-sdk/client-sesv2`
release whose `SendEmailCommand` accepts `Content.Simple.Attachments`.

## Bounds, endpoints and faults

- `ses` and `sendgrid` bound each send, and the readiness probe, with `options.requestTimeoutMs`
  (default `15000`, `0` disables). That is the provider's own bound; the mail health indicator also
  gives each probe 2 s (cached 5 s) and reads a slower answer as unreachable, whatever
  `requestTimeoutMs` says. A send that does not settle in time rejects with
  `BackendOutcomeUnknownError` (`504`): the message may have gone out, so retry with care.
- An outage answers by what may have happened to the message. A `503` (`BackendUnavailableError`)
  means it was not accepted and can be sent again; a `504` (`BackendOutcomeUnknownError`) means it
  may have gone out:

  | Provider   | Failure                                                                                                                                                                  | Answer       |
  | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
  | `smtp`     | no connection could be opened (refused, unreachable, reset, timed out), unknown host, or a greeting timeout                                                              | `503`        |
  | `smtp`     | a temporary refusal (a `4xx` reply, the greeting included)                                                                                                               | `503`        |
  | `smtp`     | any other lost or stalled connection                                                                                                                                     | `504`        |
  | `sendgrid` | refused, unreachable, unknown host, a connect timeout of the HTTP client, `429`, `503`                                                                                   | `503`        |
  | `sendgrid` | `500`, `502`, `504`, or a connection lost, or reset or timed out (`ETIMEDOUT`) while connecting; on Deno a failure while connecting answers `503`                        | `504`        |
  | `ses`      | refused, unreachable, unknown host, `429`, `503`, or a throttling or limit error, on the SDK's only attempt                                                              | `503`        |
  | `ses`      | `500`, `502`, `504`, a connection lost, or reset or timed out while connecting, or a `503` case above after the SDK retried, since an earlier attempt may have delivered | `504`        |
  | all        | any other refusal, such as a bad address or credential                                                                                                                   | masked `500` |

  The SES SDK retries every case in its `503` row by default, so with the built-in client those
  usually answer `504`. An SES endpoint that cannot be reached is one of them.

- `ses` takes `options.endpoint` (a private endpoint, or a local stand-in); without it the SDK
  addresses AWS. `options.accessKeyId` and `options.secretAccessKey` are given together. Its
  readiness probe is SES v2 `GetAccount` and reads reachable when SES answers below `500`. Names and
  domains outside ASCII are encoded for SES (since 0.15.0); the part before the `@` is not.
- A SendGrid refusal's message carries SendGrid's own first error text after the status, for the
  log. For a status the table above answers `503` or `504`, that error is the thrown error's
  `cause`; any other refusal is thrown as it is and answers a masked `500`.
- `smtp` waits 15 seconds for the connection, for the greeting and for each later answer. Change
  them with `connectionTimeoutMs`, `greetingTimeoutMs` and `socketTimeoutMs`; each must be a whole
  number of milliseconds from `1` to `2147483647` (`0` and anything else outside that throw
  `RangeError` at construction). nodemailer caches a host's DNS answer for 5 minutes, so a server
  that moves to a new address stays unreachable until then; `dnsTtlMs` makes the provider resolve
  the host through the runtime's DNS at most that often and connect to the address found, still
  verifying the host as the TLS server name. A non-finite or negative value throws `RangeError`; it
  is refused without `host`, with an injected `transport` and on a runtime without DNS. An
  IP-literal `host` needs no lookup and is connected to as given, and `localhost` is not looked up
  this way. A name that resolves to several addresses keeps the whole list: a new transport starts
  on a random one, and a send whose connection fails before any SMTP command (a refused or
  unreachable connect, a connect that times out, a server that never greets) is sent again on the
  next address, each address at most once and at most four in all; the last failure is the answer. A
  connection dropped or stalled after that is never retried, since the server may have accepted the
  message. A send that fails over can take about `connectionTimeoutMs` (or `greetingTimeoutMs`)
  times the addresses tried, so set those timeouts with that in mind. The health probe moves on in
  the same way, so one dead address does not read as an outage; each silent one can hold the probe
  for `connectionTimeoutMs` (or `greetingTimeoutMs`), and the health indicator reads an answer later
  than 2 s as unreachable.

SES v2 has no local stand-in the project's runs could use (LocalStack community answers `501`), so
the `ses` arm was proved only against an in-test capture server: what it sends and where, not that
SES accepts it. No live AWS or SendGrid account was used.

SMTP DNS refreshes share one in-flight lookup per generation. Failed and empty lookups retain the
last good transport for the TTL from the attempt (`dnsTtlMs: 0` retries each time, except while an
earlier lookup that outlived its deadline is still running); with no transport yet, a failed or
timed-out lookup lets nodemailer resolve the host itself. `connectionTimeoutMs` also bounds DNS
refreshes (default 15000 ms). Disconnect wins an in-flight connect, and replaced transports close
after active sends settle. Injected SES readiness probes are bounded by `requestTimeoutMs`, retain
their boolean results and return false on failure or timeout.

## SMTP connections and encryption

- **Encryption.** With `auth`, the connection must be encrypted: a server that does not offer it
  gets no login and the send fails. `localhost`, `127.0.0.1` and `::1` are exempt. Port 465 and
  `secure: true` encrypt from the first byte.
- **`requireTls`** changes that rule: `true` also without a login, `false` for a server that offers
  no encryption.
- **`tls`** takes `ca`, `cert`, `key`, `servername`, `rejectUnauthorized` and `minVersion`. For a
  private certificate authority pass its certificate in `ca`.
- **Reuse.** Connections are kept open and reused: at most five at a time, and up to 100 mails on
  each.
- **`transport`.** A transport you pass in is used as it is and decides about encryption, waits and
  reuse itself. `requireTls` and `tls` are refused beside it.

```typescript
import { MailPlugin } from '@setu-ts/mail-plugin';

MailPlugin({
  provider: 'smtp',
  options: {
    host: 'smtp.example.com',
    auth: { user: process.env.SMTP_USER!, pass: process.env.SMTP_PASS! },
    tls: { ca: process.env.SMTP_CA! },
  },
  defaults: { from: 'no-reply@example.com' },
});
```

## Options

| Option         | Type                                     | Default | Description                                                                                                                                                                                |
| -------------- | ---------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider`     | `'log' \| 'smtp' \| 'ses' \| 'sendgrid'` | `'log'` | Backend.                                                                                                                                                                                   |
| `options`      | per provider                             | —       | The chosen provider's own options. TypeScript refuses those of another provider. `smtp` needs `host` or `transport`, and `sendgrid` needs `apiKey`: without them `MailPlugin(...)` throws. |
| `defaults`     | `{ from?: string }`                      | —       | Applied when a message omits the field.                                                                                                                                                    |
| `templates`    | `Record<string, MailTemplate>`           | —       | Named messages for `sendTemplate`: `{{ variable }}` strings, or view components rendered through `CAPABILITIES.VIEW` (see Templates).                                                      |
| `interceptors` | `readonly MailInterceptor[]`             | —       | App-owned hooks run in order before a send; each returns the message or `false` to cancel (see below).                                                                                     |
| `events`       | `MailEventOptions`                       | —       | Limits of the mail event delivery (next table).                                                                                                                                            |

| `events` field      | Default  | Description                                                                          |
| ------------------- | -------- | ------------------------------------------------------------------------------------ |
| `maxPending`        | `10_000` | The most events waiting for one listener; a whole number from 1.                     |
| `listenerTimeoutMs` | `5000`   | When a listener call still running is reported; a whole number from 1 to 2147483647. |
| `drainTimeoutMs`    | `5000`   | How long each of the two shutdown drains waits; a whole number from 1 to 2147483647. |

Any other value is a `RangeError` when `MailPlugin(...)` is called.

`LogProvider.messages` retains the most recent 1,000 outgoing messages in send order, attachment
bytes included (its log line never carries them), so keep it to development and tests. The optional
`sink` still receives every message, including those later dropped from that retained tail.

## Runtime support

`SmtpProvider` needs raw sockets, so it runs on Node/Deno/Bun only. `LogProvider`, `SesProvider`,
and `SendGridProvider` work on every runtime including Cloudflare Workers.

## Templates

A template is one of two arms, and the two never mix in one template (a template carrying both
`view` and `html` is a compile error).

**String templates** render named `{{ variable }}` placeholders. The `html` body is
**HTML-escaped**; a variable that is absent, `undefined`, `null` or a function, or an unknown
template, **throws** rather than rendering an empty string. `{{ user.name }}` reads
`data.user.name`, unless `data` has a key spelled `user.name`.

Either kind of template may carry a `subject` with the same placeholders. It is used when the
message gives none, and it is not HTML-escaped. A subject on the message wins and is sent as
written; the template's is then not filled in, so `data` need not hold its values.

```typescript
import { MailPlugin } from '@setu-ts/mail-plugin';
import type { IMailer } from '@setu-ts/common';

declare const mailer: IMailer;

MailPlugin({
  templates: {
    receipt: { subject: 'Order {{ order.id }}', text: 'Thank you, {{ user.name }}.' },
  },
});

await mailer.sendTemplate('receipt', { to: 'ada@example.com' }, {
  order: { id: 'A-17' },
  user: { name: 'Ada' },
});
```

**Component templates** (`{ view, text? }`) render through the view engine registered under
`CAPABILITIES.VIEW` — a JSX component, an `html` tagged template, or a plain `(props) => string`
function — with `sendTemplate`'s `data` passed to each component verbatim as its props. `view`
renders the HTML body; the optional `text` renders the plain-text body and is used verbatim, so
write it as a plain `(props) => string` function — a text component written with the `html` tag or
JSX is HTML-escaped like any other, which puts entities (`&amp;`) into a plain-text mail.
Configuring one requires a `CAPABILITIES.VIEW` provider: `MailPlugin` refuses at `register()`
otherwise, naming both remedies, so the failure is a startup failure rather than a throw on the
first send.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ViewPlugin } from '@setu-ts/view-plugin';
import { MailPlugin } from '@setu-ts/mail-plugin';
import { CAPABILITIES, type IMailer } from '@setu-ts/common';
import { html } from 'hono/html';

interface WelcomeProps {
  readonly name: string;
  readonly plan: string;
}

// The `html` tag escapes `name` and `plan`; a JSX component would too.
const WelcomeHtml = (p: WelcomeProps) =>
  html`
    <h1>Welcome ${p.name}</h1>
    <p>You are on the ${p.plan} plan.</p>
  `;
const WelcomeText = (p: WelcomeProps) => `Welcome ${p.name}. You are on the ${p.plan} plan.`;

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ViewPlugin({ engine: 'hono-html' }),
    MailPlugin({
      defaults: { from: 'no-reply@example.com' },
      templates: {
        welcome: { view: WelcomeHtml, text: WelcomeText },
      },
    }),
  ],
});
await app.start();

const mailer = app.services.get<IMailer>(CAPABILITIES.MAIL);
await mailer.sendTemplate('welcome', { to: 'ada@example.com', subject: 'Welcome' }, {
  name: 'Ada',
  plan: 'team',
});
```

Two things differ from the string arm. Escaping is the rendering runtime's: an `html` template and a
JSX component escape their interpolations, while a hand-written template literal does not (the same
caveat `IViewEngine.render` carries for a page). And there is **no missing-key check**: a component
reads whatever it reads, so a key absent from `data` renders as `undefined` rather than throwing.
The committed `sendTemplate` signature types `data` as `Record<string, unknown>`; for compile-time
props, render by hand — `engine.render(WelcomeHtml, props)` on the engine resolved from
`CAPABILITIES.VIEW`, then `mailer.send({ ..., html })`.

`TemplateEngine.render` is asynchronous for both arms, because a view component's render may be.

## Interceptors and mail events

`MailPluginOptions.interceptors` are app-owned hooks that run in array order before a send — after
template rendering and before the plugin's own resolution and attachment validation, so validation
applies to the final message. Each receives the previous one's output; `send` and `sendTemplate`
share the path.

```typescript
import { MailPlugin } from '@setu-ts/mail-plugin';
import type { MailInterceptor } from '@setu-ts/common';

// Append a footer to every outgoing message…
const tagInternal: MailInterceptor = (message) => ({
  ...message,
  text: `${message.text ?? ''}\n— sent by the orders service`,
});

// …and cancel a send to a do-not-mail address.
const suppressBounced: MailInterceptor = (message) => {
  const recipients = typeof message.to === 'string' ? [message.to] : message.to;
  return recipients.includes('bounced@example.com') ? false : message;
};

MailPlugin({ provider: 'log', interceptors: [tagInternal, suppressBounced] });
```

An interceptor returning `false` cancels the send — `send` resolves without sending and a
`cancelled` event fires. A throwing or rejecting interceptor fails the send. A return that is
neither a message nor `false` is refused with
`TypeError: mail interceptor #N must return a message or false` (1-based position), failing the send
the same way a throw does. A non-array `interceptors` value, or a non-function element, throws when
`MailPlugin(...)` is called.

The plugin also emits every send's lifecycle through `CAPABILITIES.MAIL_EVENTS`: `sending` (after
the interceptors, before the provider), `sent`, `failed` (carrying the error's `name` only) and
`cancelled`. A template render error emits `failed` before the call rejects. An event carries only
the envelope — addresses, subject, and attachment names with their byte sizes — never the body or
attachment bytes; `bcc` is included, so every listener sees it. The event and its envelope are
immutable. A recipient or attachment list longer than 1000 entries keeps its first 1000 in the
envelope, and `envelope.truncated` counts the entries left out of each cut list (`{ to: 1 }` for a
send to 1001 recipients); it is absent when no list was cut. The message still goes to every entry.

```typescript
import { CAPABILITIES, type IMailEventSource } from '@setu-ts/common';

const events = ctx.services.get<IMailEventSource>(CAPABILITIES.MAIL_EVENTS);
const stop = events.subscribe((event) => {
  if (event.type === 'failed') logger.warn('mail failed', { error: event.error });
});
```

Each listener has its own queue and gets one event at a time, in emission order, so a slow listener
delays only itself. A function subscribed twice shares one queue. A call still running at
`listenerTimeoutMs` is reported and goes on, and that listener's next events wait for it. An event
that arrives at a listener's full queue is dropped for that listener. Both warnings repeat at most
once a minute, with a count. A rejecting listener logs a warning and delivery continues. An event
emitted before a listener unsubscribed is still delivered to it, and the unsubscribe function is
idempotent.

On Workers an event must be handled while its request is open: each one is handed to `waitUntil` and
given up 25 seconds after it was emitted. A waiting event is then dropped. A call still running
gives up its turn, so the listener's next call can overlap it.

Stop drains the source on `onStopping` and again on `onShutdown`, after the kernel's request drain,
so it also waits for events emitted by in-flight requests. Each drain waits at most
`drainTimeoutMs`, so a hanging listener can hold a stop for twice that. Events left after the second
are discarded with one `warn` giving their count.

## Health indicator

<!-- version:history -->

Registered under the `mail` capability. Since 0.1.0-alpha.9 it reports two signals: the provider's
lifecycle (`isReady()`) and its reachability (`isHealthy()`).

| Status | Meaning                                                                                    |
| ------ | ------------------------------------------------------------------------------------------ |
| `up`   | The provider is connected and reachable, or cannot be probed (`reachable` is `'unknown'`). |
| `down` | The provider is not connected, or is connected but unreachable.                            |

`data` reports `{ provider, reachable }`, where `reachable` is `true`, `false`, or `'unknown'` when
the provider has no liveness check (e.g. the log provider always reports `true`).

**Readiness.** The indicator is registered **outside readiness** by default. Its status mapping is
unchanged: a mail backend that is unreachable still reads `down`, so `/health` shows the outage
(503) and alerts still fire — but `/ready` ignores the indicator and stays 200, because an SMTP
outage is shared by every replica and does not stop request serving. An application that wants a
mail outage to drain its replicas restores the previous behaviour with
`HealthPlugin({ readiness: { include: ['mail'] } })`.

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `adaptNodemailerModule`       | function  |
| `adaptSesModule`              | function  |
| `createProvider`              | function  |
| `escapeHtml`                  | function  |
| `loadNodemailerModule`        | function  |
| `loadSesModule`               | function  |
| `MailPlugin`                  | function  |
| `toNodemailerMessage`         | function  |
| `toSendGridBody`              | function  |
| `toSesInput`                  | function  |
| `validateSesClient`           | function  |
| `validateSmtpTransport`       | function  |
| `LogProvider`                 | class     |
| `MailService`                 | class     |
| `SendGridProvider`            | class     |
| `SesProvider`                 | class     |
| `SmtpProvider`                | class     |
| `TemplateEngine`              | class     |
| `IMailer`                     | interface |
| `ISesClient`                  | interface |
| `ISmtpTransport`              | interface |
| `LogMailOptions`              | interface |
| `LogMailProviderOptions`      | interface |
| `LogProviderOptions`          | interface |
| `MailComponentTemplate`       | interface |
| `MailEventOptions`            | interface |
| `MailMessage`                 | interface |
| `MailPluginSharedOptions`     | interface |
| `MailServiceOptions`          | interface |
| `MailStringTemplate`          | interface |
| `NodemailerModule`            | interface |
| `RenderedTemplate`            | interface |
| `SendGridMailOptions`         | interface |
| `SendGridMailProviderOptions` | interface |
| `SendGridProviderOptions`     | interface |
| `SesMailOptions`              | interface |
| `SesMailProviderOptions`      | interface |
| `SesProviderOptions`          | interface |
| `SesSdkModule`                | interface |
| `SmtpHostOptions`             | interface |
| `SmtpMailOptions`             | interface |
| `SmtpProviderOptions`         | interface |
| `SmtpRuntime`                 | interface |
| `SmtpTlsOptions`              | interface |
| `SmtpTransportOptions`        | interface |
| `IMailHttp`                   | type      |
| `MailPluginOptions`           | type      |
| `MailProviderOptions`         | type      |
| `MailProviderType`            | type      |
| `MailTemplate`                | type      |
| `OutgoingMail`                | type      |
| `SmtpMailProviderOptions`     | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#mailplugin-setu-tsmail-plugin).
