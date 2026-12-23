# webhooks

A webhook sender and receiver in Standard Webhooks format, composed from existing plugins only —
there is no webhooks plugin, and none is needed. An order change commits with its integration event
through the transactional outbox; an inbox subscription fans it out to one delivery per enabled
endpoint of the tenant (adding each queue job only after the inbox transaction commits, and the
hourly sweep re-queues a pending delivery whose job was lost); a queue job signs each delivery with
the endpoint's secrets — every secret the endpoint still honours during a rotation window, which one
rotation at a time honours — and POSTs it through the guarded fetch. A `2xx` delivers, a `410`
disables the endpoint, a guard refusal is permanent unless the subscriber accepted the message first
(a `2xx` answered before an oversized body was refused records `delivered`), and a failed attempt
re-adds the job with the endpoint's `Retry-After` or the backoff schedule: the job schedules its own
next attempt and returns normally, because the queue has no per-job retry delay. Redelivery is for
settled deliveries only — `409` while a delivery is `pending` or `delivered`. The same app also
receives: `POST /receiver` verifies the signature over the exact bytes it read, then commits the
receipt through a tier-C idempotency record keyed on the verified `webhook-id` — exactly one copy of
a concurrent replay writes a receipt, a malformed `webhook-id` answers `400`, and the route answers
`204`.

Endpoints are per tenant (`x-tenant-id`), their secrets are stored as AES-256-GCM ciphertext keyed
through the secrets plugin's field keyring, and every delivery reaches the network through
`runtime.createGuardedFetch` — the application refuses to start on a runtime that does not offer it.
The memory database, queue and broker make the whole example run anywhere.

```bash
pnpm --dir apps/webhooks run smoke   # the end-to-end proof over HTTP
pnpm --dir apps/webhooks run test    # the unit tests
pnpm --dir apps/webhooks run start   # serves on http://localhost:3000/
```

`start` reads its configuration from the environment at startup: copy `.env.example` to `.env`
(first, or export the variables) with the development values it carries. The smoke and the tests set
their own values in-process, so they need no `.env`.

## Configuration

The settings are a typed configuration section (`WEBHOOKS_` prefix) validated when the application
starts — a bad value stops startup rather than mis-configuring the sender or the receiver.

| Variable                           | Default      | Meaning                                                                                                                                                                |
| ---------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEBHOOKS_FIELD_KEY`               | —            | The field-encryption key for the endpoint secrets: at least 32 bytes. `.env.example` carries a development value; a real deployment injects its own.                   |
| `WEBHOOKS_RECEIVER_SECRET`         | — (required) | The `whsec_`-prefixed base64 secret `POST /receiver` verifies signatures against. The application refuses to start without it.                                         |
| `WEBHOOKS_TRUSTED_ORIGINS`         | empty        | Comma-separated exact origins the guarded fetch may reach without the address check — in this example, the app's own receiver.                                         |
| `WEBHOOKS_DELIVERY_RETENTION_DAYS` | `7` (1–365)  | Days a delivery row is kept; the hourly sweep deletes older ones and re-queues pending deliveries whose job was lost (their retry slot more than 10 minutes past due). |

The delivery constants live beside the section in `src/modules/config.ts`: a 15 s bound per attempt,
inside the spec's recommended 15–30 seconds, six attempts per message, the backoff schedule, the 24
h `Retry-After` cap, the 24 h rotation window and the failure limit that disables an endpoint.

## Read, in order

- `setu.config.ts` — the composition: the plugins, the receiver excluded from tenant resolution, the
  endpoint secrets as encrypted fields, and the routes' registration.
- `src/modules/config.ts` — the `WEBHOOKS_*` section and the delivery constants.
- `src/plugins/webhooks-fetch.plugin.ts` — builds the ONE guarded fetch every delivery POSTs
  through, from the configured trusted origins; refuses to start on a runtime without the factory.
  `setu.config.ts` registers it by hand, because tests pass it a fake `fetch`, so
  `.setu-ts/check.json` silences `setu check`'s setu.E005 for this one file.
- `src/modules/entities.ts` — the stored shapes: endpoint, delivery, receipt.
- `src/modules/orders/orders.service.ts` — the business write and its integration event in one
  transaction, then `dispatch()`.
- `src/modules/endpoints/endpoints.service.ts` — registration, rotation, the generated `whsec_`
  secrets, and the listing that never shows one.
- `src/modules/deliveries/deliveries.service.ts` — the delivery job: signing with every active
  secret, the guarded fetch, the outcome branches (`delivered`, `410` disables, refusal, retry
  re-add), the fan-out, redelivery and the retention sweep.
- `src/modules/deliveries/deliveries.wiring.ts` — the plugin wiring: the inbox subscription, the
  queue processor and the hourly scheduler job.
- `src/modules/receiver/receiver.service.ts` — verification over the exact bytes and `webhook-id`
  de-duplication.
- `smoke.ts` — the example end to end over HTTP.
- `test/` — the unit tests: the delivery job on a fake guarded fetch, the endpoint routes and their
  ciphertext, the fan-out and the sweep, the receiver, and the startup refusals.

The guides go deeper: [Webhooks](https://setu-ts.dev/docs/webhooks/) covers both directions in this
format, and [Outbound requests to user-supplied URLs](https://setu-ts.dev/docs/outbound-requests/)
documents the guard itself.

## What the smoke run proves

The smoke starts the application on a free port and drives it over real HTTP:

1. **Delivered to the trusted origin.** Endpoint A is registered at the app's own receiver address —
   the one origin `WEBHOOKS_TRUSTED_ORIGINS` trusts — with the receiver's configured secret. An
   order change fans out: the delivery settles `delivered` with `lastStatus` `204` and zero failed
   attempts, and the receiver holds exactly one receipt under the delivery's `webhook-id`.
2. **Refused for `localhost`.** Endpoint B names the same server by its `localhost` spelling, which
   is not a trusted origin. Registration checked no address; the guarded fetch refuses it at send
   time, before any socket — the delivery settles `refused` with `lastError` `address`, permanently,
   with no retry.
3. **Rotation.** Rotating endpoint A's secret issues a new one and keeps the old signing for the 24
   h window — and a second rotation inside the window answers `409`. The next delivery carries one
   `v1,` signature per active secret, space-joined, and the receiver — which holds the previous
   secret — still verifies it and receipts it once.
4. **De-duplication and redelivery.** The same signed message posted to the receiver twice gets two
   `204`s and exactly one receipt. Redelivering the delivered message answers `409`; redelivering
   the `refused` one re-queues it, the guard refuses it again — permanently — under the same
   `webhook-id`.

Along the way the smoke checks tenant isolation: a second tenant sees none of these deliveries.

## Before real traffic

- **The routes are public.** The example leaves them unauthenticated so it runs as written; put
  authentication in front of `/orders`, `/endpoints` and `/deliveries` before they hold real data.
- **Bodies are bounded.** `RuntimePlugin({ maxBodyBytes: 1_048_576 })` caps every request body at 1
  MiB — the unauthenticated `/receiver` reads its body before verifying, and the bound is what keeps
  a large POST from being buffered first (a body over the cap answers `413`).
- **The secrets are development values.** `.env.example`'s key and receiver secret are committed on
  purpose; real deployments inject their own and never commit them.
- **One delivery job at a time.** The delivery job assumes one job per delivery is in flight — true
  of the example's memory queue (concurrency 1). A shared queue across replicas needs the delivery
  row claimed before the attempt runs. The shared concurrency of 1 also means one hanging endpoint
  slows every endpoint of every tenant by up to 15 s per attempt.
- **Twenty failures disable an endpoint for good.** `FAILURE_LIMIT` counts consecutive failed
  attempts across all of the endpoint's deliveries, not per message. This example's queue starts
  about one attempt per second, so a receiver that fails fast is disabled after about 20 seconds of
  steady traffic (`disabledReason: 'failing'`); more concurrency reaches the limit sooner. A
  disabled endpoint gets no new delivery rows, and the example has no route that re-enables one — an
  application adds a route that sets it back to `enabled` with `failureCount: 0` and
  `disabledReason: ''`, and picks a limit (or a time window) for its volume.
