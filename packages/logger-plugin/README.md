# @setu-ts/logger-plugin

Structured logging. Registers an `ILogger` under `CAPABILITIES.LOGGER` (`'logger'`) and, optionally,
request/response logging middleware.

Three implementations ship: `ConsoleLogger` (zero-dependency default), `PinoLogger` (over `pino`,
lazily imported or injected), and `NoopLogger`.

## Installation

```bash
npm install @setu-ts/logger-plugin
# Deno: deno add npm:@setu-ts/logger-plugin
```

```typescript
import { LoggerPlugin } from '@setu-ts/logger-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { CAPABILITIES, type ILogger } from '@setu-ts/common';

const app = createApplication({
  plugins: [RuntimePlugin(), LoggerPlugin({ transport: 'console', level: 'info' })],
});
await app.start({ port: 3000 });

const logger = app.services.get<ILogger>(CAPABILITIES.LOGGER);
logger.info('server ready', { port: 3000 });
```

## Options

The plugin's `excludePaths` accepts the same `readonly PathPattern[]` as request middleware: strings
match exactly and regular expressions match the request path.

`errorHandler` owns the caught-error diagnostic: one `warn` below 500, one `error` for 5xx. Request
logging records completion with the error responder's predicted status and rethrows; without a
responder it records 500. A custom `ErrorHandlerOptions.respond` hook can choose a different served
status; request completion still reports the rule's status. Request logging stays inside telemetry
so trace identifiers remain available.

Without a registered logger, unhandled kernel errors and handled 5xx use the runtime's `reportError`
sink (one JSON line to stderr; Workers uses its platform log channel). Handled 4xx stays silent
without a logger. Registering a logger selects it exclusively, including a no-op logger.

<!-- version:history -->

| Option                 | Type                                   | Default               | Description                                                                                             |
| ---------------------- | -------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------- |
| `level`                | `LogLevel`                             | `'info'`              | Minimum level to emit.                                                                                  |
| `transport`            | `LoggerTransport`                      | `'console'`           | Implementation: `'console'`, `'pino'`, `'noop'`, or `'custom'`.                                         |
| `logger`               | `ILogger`                              | —                     | Required only with `'custom'`; refused with other transports. Since 0.11.0.                             |
| `pretty`               | `boolean`                              | `false`               | Pretty-print entries (console transport only).                                                          |
| `redact`               | `readonly string[]`                    | Secret-field patterns | Dot-paths to redact from metadata; pass `[]` to opt out of the secure defaults.                         |
| `redaction`            | `RedactionPolicy \| IRedactionService` | —                     | Shared policy or service applied before log egress.                                                     |
| `requestLogging`       | `boolean`                              | `false`               | Register request/response logging middleware.                                                           |
| `slowRequestThreshold` | `number`                               | `5000`                | Requests slower than this (ms) log at `warn`. A finite number of at least `0`.                          |
| `excludePaths`         | `readonly PathPattern[]`               | `[]`                  | Paths excluded from request logging. A string is an EXACT match; a `RegExp` is tested against the path. |
| `pinoFactory`          | `PinoFactory`                          | —                     | Inject a pre-loaded Pino factory, skipping the import.                                                  |

## Pino

`pino` is an **optional** dependency, lazily imported only when `transport: 'pino'` is configured —
a console-logging application never pulls it in. You may also inject a pre-built factory via
`PinoLoggerOptions` to skip the import entirely.

Lines go to stdout through the `console.log` in place when the logger is created; one replaced later
is not used. On Node, a reader that is far behind when the process exits misses the last lines,
unless the entry waits for it, as the generated entries do for up to 2 seconds. An injected
`pinoFactory` also decides where lines go: plain `pino` writes to its own destination.

## Custom logger

<!-- version:history -->

Since 0.11.0, `transport: 'custom'` accepts an `ILogger` adapter. Level filtering, default secret
redaction, explicit `redact` paths, a `redaction` policy/service, request logging and trace
correlation apply before metadata reaches your sink. Children delegate to the adapter's `child()`
with redacted bindings and keep these controls. Invalid logger/transport combinations throw an
`Error` named `LoggerConfigurationError` at plugin construction. Your sink may filter further. As on
every transport, a log call never throws: metadata that throws while being read is replaced by
`[unserializable metadata]`, and if your sink throws on a log call, or its `async` method rejects,
that record is dropped rather than failing the request that logged it. If your sink's `child()`
throws or returns a promise, the child keeps the parent sink and its records carry none of the new
bindings (such as `requestId`). The first sink failure is reported once on stderr, naming only the
error's class, so a broken sink does not go unnoticed.

For example, adapt an existing Winston-shaped sink without adding a framework dependency:

```typescript
import type { ILogger, LogLevel, LogMetadata } from '@setu-ts/common';

interface IWinstonSink {
  log(level: string, message: string, metadata?: LogMetadata): void;
  child(bindings: LogMetadata): IWinstonSink;
}

function adapt(sink: IWinstonSink): ILogger {
  const emit = (level: LogLevel) => (message: string, metadata?: LogMetadata): void =>
    sink.log(level === 'fatal' ? 'error' : level === 'trace' ? 'debug' : level, message, metadata);
  return {
    level: 'trace',
    fatal: emit('fatal'), error: emit('error'), warn: emit('warn'),
    info: emit('info'), debug: emit('debug'), trace: emit('trace'),
    child: (bindings) => adapt(sink.child(bindings)),
  };
}

// Your application's existing logger instance.
declare const existingSink: IWinstonSink;
LoggerPlugin({ transport: 'custom', logger: adapt(existingSink), requestLogging: true });
```

## Request logging

<!-- version:history -->

Since 0.11.0, `createRequestLoggerMiddleware(options)` emits one `info` entry for each request that
reaches it: `request completed`, carrying `method`, `path`, `status`, `duration` and the child
logger's `requestId`. It runs at priority 100, so a request that an earlier middleware answers, such
as a refused tenant, writes no such line. For example, console output is a self-contained JSON line:

```text
{"level":"info","time":1730000000000,"msg":"request completed","requestId":"req-1","method":"GET","path":"/users","status":200,"duration":12}
```

<!-- version:history -->

`request received` now logs at `debug`. Set `LoggerPlugin({ requestLogging: true, level: 'debug' })`
to emit both arrival and completion again. When the child's exposed level excludes debug, the
middleware skips building arrival metadata; if no level is readable, it delegates filtering to
`debug()`. Slow requests still add a `warn` entry and thrown errors retain their predicted
completion status. Since 0.14.0 an accepted WebSocket upgrade is recorded as `status: 101`, and a
request whose client left before the response (its signal aborted) as `status: 499` with
`aborted: true`. A fault that is not that abort keeps its 5xx status, and a request nothing answered
is logged `500`, as the client gets it. The line of an answer that is no stream is written before
the adapter sends anything, so a client that leaves later is logged with the real status. On Deno
the first read of `request.signal` prints Deno's own notice once per process ("Deno.serve:
request.signal aborts on successful responses (legacy behavior)…"); request logging, metrics and
telemetry read it, so the notice appears in any Deno application that uses one of them. Run Deno
with `--unstable-no-legacy-abort` to remove it: Deno still aborts the signal when a client
disconnects before the response (measured on Deno 2.9.6), which is all the logger and the kernel
rely on. Durations use the monotonic clock (`runtime.hrtime()`), never a wall-clock epoch.

An answer that is a stream gets its `request completed` line when the body ends, with
`aborted: true` when the client left and `failed: true` when the body broke. A `HEAD` request on
such a route is not marked `aborted` because the server drops its body. `slow request` looks at the
time until the answer started.

The request logger records `method` and the concrete `path` (no query string) on every record it
writes: `request completed` at `info` (with `status` and `duration`), `request received` at `debug`,
and `slow request` at `warn` (with `duration` and `threshold`, not written for a request that threw)
— the path as the client sent it, not a route template. The database-plugin scrub covers database
errors only, so an identifier in a path segment reaches the log. To keep it out: `excludePaths`
(skips the request's records), a `redaction` field redactor for `path`, or `redact` (which replaces
the default secret patterns, so re-list them).

The scaffolded templates opt in with `requestLogging: true` and exclude `/live`, `/ready`, `/health`
and `/metrics`, so probe traffic writes no line. The plugin's own default stays `false`.

## Trace correlation

With a `CAPABILITIES.TELEMETRY` provider registered, every record carries the active span's
`trace_id` and `span_id`, so an operator holding a trace id can find the log lines and one holding a
log line can find the trace.

```json
{
  "level": "info",
  "msg": "order created",
  "trace_id": "0af7651916cd43dd8448eb211c80319c",
  "span_id": "b7ad6b7169203331"
}
```

The names are snake_case rather than this framework's usual camelCase, deliberately: they exist to
be read by a log backend, and the OpenTelemetry log-correlation convention Loki, Elastic and the
collector's own processors key on is snake_case.

Enrichment covers every level and child loggers, so `logger.child({ requestId })` still carries
them. Your own `trace_id` in the metadata wins. **Without telemetry, or outside any span, the record
is byte-identical to before** — as it is when the telemetry service cannot report an active span, or
when reading it throws: the read is guarded end to end, because an observability enrichment must
never turn logging into the fault.

> The value registered under `CAPABILITIES.LOGGER` is an internal decorator wrapping the configured
> transport, so `instanceof ConsoleLogger` on the resolved capability does not hold. `ILogger` is
> the contract.

## Redaction

Loggers apply `redaction` after normalizing metadata and before the legacy `redact` list. Supply a
shared `RedactionPolicy` (or an `IRedactionService`) to use the same policy in other egress plugins:

```typescript
import { DATA_CLASSIFICATIONS } from '@setu-ts/common';

LoggerPlugin({
  redaction: { fields: { 'user.email': DATA_CLASSIFICATIONS.PII } },
});
```

A `fields` value is either a classification — a `DATA_CLASSIFICATIONS` member (`'pii'`, `'phi'`,
`'pci'`, `'secret'`) or an application-defined string the framework does not know, which reaches
`redactors[<string>]` — or a `FieldRedaction` (`{ classification, redactor? }`) carrying a
per-pattern redactor. See
[the `common` Redaction section](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#redaction)
for the full policy shape and the selection precedence.

The legacy `redact` option remains supported and wins when it overlaps a policy. With no explicit
`redact` list, passwords, tokens, keys and cookies are masked at any depth and in any spelling:
`accessToken`, `access_token`, `Access-Token`. The names are `DEFAULT_SECRET_FIELD_PATTERNS` of
`@setu-ts/common`. A list of your own replaces them; `redact: []` masks nothing.

Metadata cannot replace the level, time or message of a line. A field with the name `level`, `time`
or `msg` is written with an underscore, such as `_level`.

## Exports

| Export                          | Kind      |
| ------------------------------- | --------- |
| `createRequestLoggerMiddleware` | function  |
| `LoggerPlugin`                  | function  |
| `ConsoleLogger`                 | class     |
| `NoopLogger`                    | class     |
| `PinoLogger`                    | class     |
| `ConsoleLoggerOptions`          | interface |
| `LoggerPluginOptions`           | interface |
| `NoopLoggerOptions`             | interface |
| `PinoLoggerOptions`             | interface |
| `RequestLoggerOptions`          | interface |
| `LoggerTransport`               | type      |
| `PinoFactory`                   | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#loggerplugin-setu-tslogger-plugin).
