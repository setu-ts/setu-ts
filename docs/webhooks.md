# Webhooks

Two directions, one format. **Receiving**: verify the provider's signature over the raw bytes before
writing anything, commit the work with its tier-C idempotency record, and answer `2xx` quickly;
heavy work goes through the outbox or a queue job. **Sending**: fan a committed business change out
to every endpoint a tenant registered, sign each delivery, and POST it through the guarded fetch —
[Outbound requests to user-supplied URLs](./outbound-requests.md) documents that guard; this guide
documents what a webhook sender does around it.

Both directions speak the
[Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks) format through the
`standardwebhooks` npm library — `new Webhook(secret)`, `sign`, `verify` — and the whole of both is
composed from existing plugins in the [webhooks example](../apps/webhooks): there is no webhooks
plugin, and none is needed. Its [README](../apps/webhooks/README.md) is the walkthrough; the fences
below are short sketches true to its code. A provider that does not follow Standard Webhooks keeps
its own signing format; what carries over from this guide to any provider is the shape — verify over
the raw bytes before any work, de-duplicate on the message id, answer `2xx` quickly.

## The format

A delivery carries three headers:

| Header              | Value                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `webhook-id`        | The message's id. Stable across retries and redeliveries of the same message; the receiver's de-duplication key.            |
| `webhook-timestamp` | Epoch seconds at signing. The receiver refuses timestamps outside its tolerance.                                            |
| `webhook-signature` | `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`; during a secret rotation, several space-separated `v1,` signatures. |

Secrets are `whsec_`-prefixed base64 values. The library implements the format on every runtime:
`new Webhook(secret).sign(msgId, timestamp, payload)` produces one `v1,` signature, and
`new Webhook(secret).verify(payload, headers)` accepts any space-separated signature, checks the
timestamp against its ±5-minute tolerance, and throws `WebhookVerificationError` otherwise. Never
log the secret or a signature.

The semantics a sender must honour:

- Only `2xx` is success. The guarded fetch refuses a redirect (`301`/`302`/`303`/`307`/`308`) for
  good; any other non-`2xx` is a failed attempt and is retried.
- `410` means the endpoint is gone: disable it, do not retry.
- `Retry-After` (integer seconds or an HTTP date) names when to try again.
- Bound every request — the spec recommends 15–30 seconds — and retry with exponential backoff.
- The receiver de-duplicates on `webhook-id`, so redelivering a message must keep its id.

## Receiving

### Verify before any work

Verify the provider's signature over the **raw bytes**, before JSON parsing or validation
middleware. `IRequest.bytes()` supplies the raw body; no JSON or body-validation middleware should
precede this route, because any re-serialization would break the signature. Use the library's
`verify` rather than comparing signature strings: it checks every space-separated `v1,` signature
and refuses a timestamp outside its tolerance, so an old captured request is refused even after its
idempotency record has been purged. The secret comes from your secret manager or configuration,
never from the request.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IIdempotencyService } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { Webhook, WebhookVerificationError } from 'standardwebhooks';

interface Delivery { id: string; type: string; }

const maxBodyBytes = 1024 * 1024;
export const webhookRuntime = RuntimePlugin({ maxBodyBytes });

export function registerWebhook(app: IKernelApplication, secret: string): void {
  app.router.post('/webhooks/provider', async (ctx) => {
    const declaredLength = ctx.request.headers.get('content-length');
    if (declaredLength !== null && Number(declaredLength) > maxBodyBytes) {
      return ctx.response.status(413).json({ error: 'Delivery too large' });
    }
    const raw = await ctx.request.bytes();
    const webhookId = ctx.request.headers.get('webhook-id');
    const timestamp = ctx.request.headers.get('webhook-timestamp');
    const signature = ctx.request.headers.get('webhook-signature');
    if (webhookId === null || timestamp === null || signature === null ||
      !/^[\x21\x23-\x7e]{1,255}$/.test(webhookId)) {
      return ctx.response.status(401).json({ error: 'Invalid delivery' });
    }
    try {
      new Webhook(secret).verify(raw, {
        'webhook-id': webhookId,
        'webhook-timestamp': timestamp,
        'webhook-signature': signature,
      });
    } catch (error) {
      if (error instanceof WebhookVerificationError) {
        return ctx.response.status(401).json({ error: 'Invalid delivery' });
      }
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
    catch { return ctx.response.status(400).json({ error: 'Invalid event' }); }
    if (typeof parsed !== 'object' || parsed === null ||
      !('id' in parsed) || typeof parsed.id !== 'string' ||
      !/^[\x21\x23-\x7e]{1,255}$/.test(parsed.id) ||
      !('type' in parsed) || typeof parsed.type !== 'string') {
      return ctx.response.status(400).json({ error: 'Invalid event' });
    }
    const event: Delivery = { id: parsed.id, type: parsed.type };
    const idempotency = ctx.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
    const { value } = await idempotency.within<{ accepted: true }, IUnitOfWork>({
      key: webhookId,
      namespace: 'webhooks.receive',
      scope: 'webhook:provider',
      fingerprint: { id: event.id, type: event.type },
    }, async (uow) => {
      // Apply this event's business changes through this same unit of work.
      await uow.getRepository<Delivery>('WebhookReceipt').create(event);
      return { accepted: true };
    });
    return ctx.response.status(200).json(value);
  });
}
```

Bound the body read with `RuntimePlugin({ maxBodyBytes })`; the example uses 1 MiB and also refuses
an oversized declared `Content-Length` before `bytes()`. The runtime bound is still required when
the header is absent or understates the body size.

If global CSRF protection is enabled, exclude only `/webhooks/provider` from both session-plugin
form CSRF (`csrf.exclude: ['/webhooks/provider']`) and http-security's
`csrfMiddleware({ exclude: ['/webhooks/provider'] })`. The verified signature is this route's CSRF
defence. Keep CSRF enabled for the rest of the application; never disable it wholesale.

Register the bounded `webhookRuntime` above, `DatabasePlugin`, `SchedulerPlugin` and
`IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore() } })`, then start the
application and call `registerWebhook` with the secret from your secret manager. The
[tier-C README example](../packages/idempotency-plugin/README.md#tier-c-the-work-and-its-record-commit-together)
shows that composition; Workers instead need manual purge from a Cron Trigger. Install the outer
[error handler](../packages/exceptions/README.md) so a retryable refusal reaches the provider as an
HTTP error.

### De-duplicate with tier C

Use the verified `webhook-id` as `key`; it must be 1–255 characters in `0x21`–`0x7E`, excluding `"`,
so the example refuses ids outside that grammar before `within` — a hostile sender controls the
header. `scope` is required and normally comes from authenticated identity. Webhooks have no
signed-in principal: the fixed `webhook:provider` scope deliberately shares the verified provider's
events across deliveries. Use a distinct scope for each provider/account whose event-id space is
independent, and derive it from trusted endpoint configuration rather than an unsigned request
field. A concurrent duplicate can reject with a retryable `409` before the winner commits; the
provider should retry that non-2xx response.

Keep `within`'s `ttlMs` greater than twice the timestamp tolerance plus the allowed clock skew: the
same signed timestamp can be accepted both before and after its stated time. With the library's
five-minute tolerance, retain records for more than ten minutes plus skew. The default 86,400,000 ms
(24 hours) is sufficient here; the supported minimum of 60,000 ms is not.

Fingerprint stable semantic fields, here `{ id, type }`, rather than the entire parsed body. Retry
metadata can change without changing the event. A changed fingerprint under the same key is refused
with `422 fingerprint-mismatch`; repeatedly retrying that changed request will not fix the mismatch.
Include every field that determines your own business operation in its fingerprint.

Tier B's `idempotent()` can answer a concurrent pair `[200, 409]` and does not commit the business
write with the idempotency record. Tier C commits both together; a committed duplicate returns the
stored result without running the callback. See
[store guarantees](../packages/idempotency-plugin/README.md#store-guarantees).

### Side effects: integration events or queue jobs

For an integration event, write the outbox row **inside** the `within` callback using the supplied
unit of work. This is valid only when both stores use the same database; a store on another database
receives a row its relay cannot see. Dispatch after commit. The event definition below is supplied
by the application, as in the
[integration-event guide](./messaging-reliability.md#integration-events):

```typescript
import type { IIdempotencyService } from '@setu-ts/common';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import type { IOutbox, IntegrationEventDefinition } from '@setu-ts/messaging-plugin';

export async function acceptAndPublish(
  idempotency: IIdempotencyService,
  outbox: IOutbox,
  definition: IntegrationEventDefinition<{ id: string }>,
  webhookId: string,
  event: { id: string },
): Promise<void> {
  await idempotency.within({ key: webhookId, namespace: 'webhooks.publish', scope: 'webhook:provider' },
    async (uow: IUnitOfWork) => {
      await uow.getRepository('WebhookReceipt').create(event);
      await outbox.write(uow, definition, event);
      return { accepted: true };
    });
  outbox.dispatch();
}
```

The M107 outbox targets integration events, not `IQueue`. For a queue job, enqueue **after** commit
on **every accepted delivery, including a replay**: a crash after commit but before enqueue must be
recoverable by the provider's retry. Make the job itself idempotent with `idempotentIngress`. Use
the verified `webhook-id` in `ctx.payload.data.webhookId` as its explicit key: `ctx.payload` is the
whole `IJob`, and its top-level `id` changes on every enqueue. The built-in `'auto'` and `'job-id'`
key sources also read that job id, so this recipe requires a custom key reading the job data:

```typescript
import type { IIdempotencyService, IQueue } from '@setu-ts/common';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import { idempotentIngress } from '@setu-ts/idempotency-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';

export const queuePlugin = QueuePlugin({
  behaviors: [idempotentIngress({
    jobNames: ['process-webhook'],
    key: (ctx) => {
      const job = ctx.payload;
      if (typeof job !== 'object' || job === null || !('data' in job)) return undefined;
      const data = job.data;
      return typeof data === 'object' && data !== null && 'webhookId' in data &&
        typeof data.webhookId === 'string' ? data.webhookId : undefined;
    },
  })],
});

export async function acceptAndEnqueue(
  idempotency: IIdempotencyService, queue: IQueue, webhookId: string, event: { id: string },
): Promise<void> {
  await idempotency.within({ key: webhookId, namespace: 'webhooks.queue', scope: 'webhook:provider' },
    async (uow: IUnitOfWork) => {
      await uow.getRepository('WebhookReceipt').create(event);
      return { accepted: true };
    });
  await queue.add('process-webhook', { webhookId, event });
}
```

Do not suppress enqueue when `replayed` is true. A failed enqueue must yield a non-2xx response so
the provider retries. The ingress behavior needs a shared tier-B store for cross-replica
de-duplication, a lease long enough for the job, and a TTL covering redelivery. It prevents
duplicate processing within that store's limits; external effects still need the provider's own
idempotency key. See the
[idempotency ingress contract](../packages/idempotency-plugin/README.md#ingress-the-allow-list-and-the-consumer-identity).

Keep the verified request path short: commit, schedule durable follow-up work, and return `2xx`.

## Sending

### Endpoints per tenant

A tenant registers endpoints with `POST /endpoints` —
`{ "url": "https://hooks.example.com/orders" }`, or with a pre-shared `secret` for a receiver whose
secret its own configuration fixes. A generated secret is `whsec_` + 32 random bytes, base64. Both
`secret` and `previousSecret` are encrypted fields: `DatabasePlugin({ encryption })` stores them as
AES-256-GCM ciphertext keyed through the `SecretsPlugin` field-keyring, and only the create and
rotate responses ever show a secret; the listing never does. Registration validates the URL
(`new URL`, `http:` or `https:` only) but checks no address — the guarded fetch checks the address
at send time, where it counts.

### The write, its event, and the fan-out

The business write and its integration event commit in one transaction through the outbox, and
`dispatch()` runs after the commit resolves: no event for a rolled-back order, and no order whose
event was lost.

```typescript
import { defineIntegrationEvent } from '@setu-ts/messaging-plugin';
import type { IOutbox } from '@setu-ts/messaging-plugin';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import type { IRuntimeServices } from '@setu-ts/common';

interface OrderChanged {
  readonly orderId: string;
  readonly tenantId: string;
  readonly action: 'created' | 'updated';
  readonly total: number;
  readonly occurredAt: string;
}

/** The versioned integration event; the topic carries the version. */
export const orderChanged = defineIntegrationEvent<OrderChanged>({
  type: 'order.changed',
  version: 1,
  topic: 'orders.changed.v1',
  parse: (value) => value as OrderChanged,
});

declare const db: IDatabaseService;
declare const outbox: IOutbox;
declare const runtime: IRuntimeServices;
declare const orders: (uow: IUnitOfWork) => {
  create(row: Record<string, unknown>): Promise<{ id: string; total: number }>;
};

export async function createOrder(tenantId: string, total: number): Promise<void> {
  const now = runtime.now();
  await db.transaction(async (uow: IUnitOfWork) => {
    const created = await orders(uow).create({
      id: runtime.uuid(),
      tenantId,
      total,
      createdAt: now,
      updatedAt: now,
    });
    await outbox.write(
      uow,
      orderChanged,
      {
        orderId: created.id,
        tenantId,
        action: 'created',
        total: created.total,
        occurredAt: new Date(now).toISOString(),
      },
      { tenantId },
    );
  });
  outbox.dispatch();
}
```

The fan-out consumes the committed event through the messaging plugin's inbox: one delivery row per
**enabled** endpoint, created through the inbox's unit of work, so the rows commit with its marker.
The `webhook-id` is `msg_<envelope id>_<endpoint id>`: stable across retries and redeliveries, which
is what lets the receiver de-duplicate.

The queue jobs are added only **after** that transaction commits. A job added inside it could reach
a worker before the row exists; the worker would find nothing and the committed row would wait for
the hourly sweep. So the handler collects the job data in an async context, and a wrapper around the
subscription's handler adds the jobs once the inbox has committed. A process that stops between the
commit and the add leaves its rows `pending`; the sweep re-queues them.

```typescript
import { onIntegrationEvent } from '@setu-ts/messaging-plugin';
import type { MessageMetadata, RegistryFactory, IRuntimeServices } from '@setu-ts/common';
import type { SubscriptionDefinition, IntegrationEventDefinition } from '@setu-ts/messaging-plugin';
import type { IQueue } from '@setu-ts/common';
import type { IUnitOfWork } from '@setu-ts/database-plugin';

interface OrderChanged {
  readonly orderId: string;
  readonly tenantId: string;
  readonly action: 'created' | 'updated';
  readonly total: number;
  readonly occurredAt: string;
}

interface DeliveryJob {
  readonly tenantId: string;
  readonly deliveryId: string;
}

// The producer's definition (the fence above); the inbox validates the delivered
// envelope against it before this handler runs.
declare const orderChanged: IntegrationEventDefinition<OrderChanged>;
declare const queue: IQueue;
declare const runtime: IRuntimeServices;
declare const endpoints: (tenantId: string) => Promise<readonly { readonly id: string }[]>;
declare const deliveries: (
  tenantId: string,
  uow: IUnitOfWork,
) => { create(row: Record<string, unknown>): Promise<{ id: string }> };

async function addJobs(jobs: readonly DeliveryJob[]): Promise<void> {
  for (const job of jobs) await queue.add('webhook-delivery', job, { maxAttempts: 1 });
}

export const webhookSubscription: RegistryFactory<SubscriptionDefinition> = (services) => {
  const collecting = runtime.createAsyncContext?.<DeliveryJob[]>();
  const definition = onIntegrationEvent(
    orderChanged,
    async (payload, envelope, _metadata, uow: IUnitOfWork) => {
      const jobs: DeliveryJob[] = [];
      for (const endpoint of await endpoints(payload.tenantId)) {
        const created = await deliveries(payload.tenantId, uow).create({
          // The stable Standard Webhooks message id: envelope id, then endpoint id.
          webhookId: `msg_${envelope.id}_${endpoint.id}`,
          eventType: envelope.type,
          payload: JSON.stringify({ id: envelope.id, type: envelope.type, data: payload }),
          status: 'pending',
        });
        jobs.push({ tenantId: payload.tenantId, deliveryId: created.id });
      }
      // Still inside the transaction: hand the jobs out instead of adding them.
      const collector = collecting?.get();
      if (collector !== undefined) collector.push(...jobs);
      else await addJobs(jobs);
    },
    { inbox: { consumer: 'webhook-fanout' } },
  )(services);
  return {
    ...definition,
    handler: async (raw: unknown, metadata: MessageMetadata) => {
      if (collecting === undefined) return definition.handler(raw, metadata);
      const collected: DeliveryJob[] = [];
      await collecting.run(collected, () => definition.handler(raw, metadata));
      // The inbox's transaction has finished. A job for a rolled-back row finds
      // nothing and returns.
      await addJobs(collected);
    },
  };
};
```

### The delivery job

Every delivery POSTs through the ONE guarded fetch built at startup — `runtime.createGuardedFetch`
with `timeoutMs: 15_000`, inside the spec's recommended 15–30 seconds, and the configured trusted
origins. [Outbound requests to user-supplied URLs](./outbound-requests.md) documents the guard
itself: its refusal reasons, the address rules, and the runtimes that offer it. A refusal is
permanent: the delivery settles `refused` with the reason and is never retried.

Every delivery of every endpoint of every tenant runs through one queue job name
(`webhook-delivery`) with one concurrency limit — 1 in the example. Each attempt to a hanging
endpoint holds a slot for the full 15 s guarded-fetch bound, so at concurrency 1 each attempt to one
hanging endpoint stalls every other delivery, of every tenant, for up to 15 s. A production setup
raises the queue's concurrency and keeps the 15 s bound. The queue's `concurrency` and `limiter` are
per job name, not per endpoint, so a per-endpoint limit is the application's to build — for example
by delaying or skipping a slow or failing endpoint's jobs while it is failing.

```typescript
import { OutboundRequestRefusedError } from '@setu-ts/common';
import type { GuardedFetch } from '@setu-ts/common';
import { Webhook } from 'standardwebhooks';

declare const guardedFetch: GuardedFetch;
declare const now: () => number;
declare const endpoint: {
  readonly url: string;
  readonly secret: string;
  readonly previousSecret: string;
  readonly previousSecretUntil: number;
  readonly failureCount: number;
};
declare const delivery: {
  readonly webhookId: string;
  readonly payload: string;
  readonly attempts: number;
};
declare const settle: (
  status: 'delivered' | 'failed' | 'refused',
  lastError: string,
) => Promise<void>;
declare const disable: (reason: 'gone' | 'failing') => Promise<void>;
declare const requeue: (delayMs: number) => Promise<void>;
declare const retryDelayMs: (response: Response | null, attempt: number) => number;
declare const MAX_ATTEMPTS: number;
declare const FAILURE_LIMIT: number;

// One `v1,` signature per secret the endpoint still honours, space-joined:
// inside a rotation window, the receiver holding either secret verifies.
function signatureHeader(webhookId: string, payload: string): string {
  const at = new Date(now());
  const signatures = [new Webhook(endpoint.secret).sign(webhookId, at, payload)];
  if (endpoint.previousSecret !== '' && endpoint.previousSecretUntil > now()) {
    signatures.push(new Webhook(endpoint.previousSecret).sign(webhookId, at, payload));
  }
  return signatures.join(' ');
}

// Every outcome returns normally — the queue has no per-job retry delay, so a
// throw would retry on the plugin-wide schedule instead of the delay this job
// owns — and settles the delivery row.
export async function runDelivery(): Promise<void> {
  let response: Response | null = null;
  let fault: string | null = null;
  try {
    response = await guardedFetch(endpoint.url, {
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/json',
        'webhook-id': delivery.webhookId,
        'webhook-timestamp': String(Math.floor(now() / 1_000)),
        'webhook-signature': signatureHeader(delivery.webhookId, delivery.payload),
      }),
      body: delivery.payload,
    });
  } catch (error) {
    if (error instanceof OutboundRequestRefusedError) {
      // The guard refused the address, protocol or redirect: permanent, no retry.
      await settle('refused', error.reason);
      return;
    }
    // A timeout or connection fault: a failed attempt like any other.
    fault = error instanceof Error ? error.name : 'error';
  }
  // Only 2xx is success; any other status is a failed attempt (redirects never get here: the
  // guard refuses them above).
  if (response !== null && response.status >= 200 && response.status < 300) {
    await settle('delivered', '');
    return;
  }
  if (response !== null && response.status === 410) {
    // The subscriber says the endpoint is gone: disable it, settle the message.
    await disable('gone');
    await settle('failed', 'gone');
    return;
  }
  const attempts = delivery.attempts + 1;
  const failureCount = endpoint.failureCount + 1;
  if (failureCount >= FAILURE_LIMIT) await disable('failing');
  if (attempts < MAX_ATTEMPTS) {
    // `Retry-After` when it names a usable delay, else the backoff schedule.
    await requeue(retryDelayMs(response, attempts));
    return;
  }
  await settle('failed', fault ?? (response === null ? 'error' : `HTTP ${String(response.status)}`));
}
```

The retry delay the example honours: `Retry-After` as integer seconds or an HTTP date — a past date,
a non-integer, or garbage is ignored — capped at 24 hours; otherwise the backoff schedule for the
attempt number (5 s, 5 min, 30 min, 2 h, 5 h after the first). After the sixth failed attempt the
delivery settles `failed`, and an endpoint whose consecutive failures reach the limit (20) is
disabled with `disabledReason: 'failing'`; a delivered message resets the count. The count is
consecutive failed attempts across all of the endpoint's deliveries, not per message, so under
steady traffic a short receiver outage disables the endpoint: about 20 seconds at the example's rate
of one attempt per second, and sooner with more concurrency. A disabled endpoint gets no further
deliveries: the fan-out creates rows only for enabled endpoints, and a row already pending when the
endpoint was disabled settles `failed` with `lastError: 'endpoint-disabled'` on its next attempt.
The example has no route that re-enables an endpoint; an application adds one that sets it back to
`enabled` with `failureCount: 0` and `disabledReason: ''`, and chooses a limit (or a time window)
that suits its volume. `POST /endpoints/:id/rotate` issues the new secret and keeps the old one
signing (and verifying) for a 24-hour window — the job signs with every secret the endpoint still
honours, so a receiver updated to the new secret, or still holding the old one, verifies inside the
window.

### Redelivery, the delivery log, and cleanup

`GET /deliveries` lists the tenant's deliveries — status (`pending`, `delivered`, `failed`,
`refused`), `attempts`, `lastStatus`, `lastError` and `nextAttemptAt`; the signed payload is not
part of the response. `POST /deliveries/:id/redeliver` resets the row and re-adds the job with the
**same** `webhook-id`: a retry is the same message, and the receiver de-duplicates on it. An hourly
scheduler `every` job deletes delivery rows older than `WEBHOOKS_DELIVERY_RETENTION_DAYS` (7 by
default), so the log stays bounded.

The whole of both directions — composition, every route, the unit tests and the smoke run that
delivers over a trusted origin, is refused for an untrusted one, rotates a secret and de-duplicates
— lives in the [webhooks example](../apps/webhooks).
