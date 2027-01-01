import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { CAPABILITIES } from '@setu-ts/common';
import type { IResiliencePolicy, IServiceRegistry } from '@setu-ts/common';
import { grpcClient } from '@setu-ts/grpc-plugin';
import { BillingService } from '@grpc-workspace/contracts';

/** The orders view of billing's `Quote` procedure — the plugin's client, or a test fake. */
export type BillingClient = Client<typeof BillingService>;

/**
 * Billing's client, from the `GrpcPlugin` this member registers for calling only
 * (`src/transport/index.ts`, rendered by the CLI from `dependsOn`).
 *
 * The plugin owns everything about the call: each one resolves `billing`
 * through service discovery and reports the outcome back (an instance that
 * refuses connections is ejected), every call to one instance shares one HTTP/2
 * session, a call has a 5 s deadline, and the active trace travels as
 * `traceparent`. The same arguments return the same client, so asking per
 * request costs a lookup.
 *
 * @param services - The application's service registry
 * @returns The client
 */
export function billingClient(services: IServiceRegistry): BillingClient {
  return grpcClient(services, BillingService, 'billing');
}

/** One retry policy per application: its state is built once, never per request. */
const policies = new WeakMap<IServiceRegistry, IResiliencePolicy>();

/**
 * The retry policy every billing call runs through, built once per application
 * on first use and shared by every request after it.
 *
 * `Quote` only prices items, so a repeated call is safe. Three attempts with
 * jittered exponential backoff. `retryOn` narrows the retry to `Unavailable`:
 * the default predicate would also retry `DeadlineExceeded`, `Internal` and
 * other codes the gRPC client marks retryable, and three 5 s deadlines would
 * hold an order for over 15 s. An unknown SKU (`InvalidArgument`) fails at once.
 *
 * @param services - The application's service registry
 * @returns The application's billing policy
 */
export function billingPolicy(services: IServiceRegistry): IResiliencePolicy {
  let policy = policies.get(services);
  if (policy === undefined) {
    policy = services.get(CAPABILITIES.RESILIENCE).policy({
      retry: {
        limit: 3,
        delayMs: 100,
        backoff: 'exponential',
        retryOn: (error) => error instanceof ConnectError && error.code === Code.Unavailable,
      },
    });
    policies.set(services, policy);
  }
  return policy;
}
