/**
 * An HTTP call through service discovery that reports its own outcome.
 *
 * @module
 */
import {
  breakerOutcomeOf,
  httpStatusHintOf,
  toBackendFault,
  withHttpStatusHint,
} from '@setu-ts/common';
import type { IServiceDiscovery } from '@setu-ts/common';
import { DiscoveryUnavailableError } from '../errors.ts';
import { instanceUrl } from './instance-url.ts';

/**
 * Picks an instance of a service, sends one HTTP request to it and reports the
 * result, so an instance that keeps failing is taken out of use.
 *
 * It sends the request once: put a retry around the call to try another
 * instance. An answer below 500 is a success, an answer from 500 on or a failed
 * connection a failure. A call its caller cancelled through `init.signal` is not
 * reported; one that ran into `AbortSignal.timeout()` is a failure.
 *
 * @example
 * ```typescript
 * const response = await discoveryFetch(discovery, 'billing', '/invoices', {
 *   signal: AbortSignal.timeout(2000),
 * });
 * ```
 * @param discovery - The service registered under `CAPABILITIES.SERVICE_DISCOVERY`
 * @param serviceName - Logical service name
 * @param path - Path and query on the instance
 * @param init - Passed to `fetch`
 * @returns The response, whatever its status
 * @throws {DiscoveryUnavailableError} When the service has no instance; a route
 * that lets it through answers 503
 * @throws What `fetch` rejected with, after it was reported
 * @since 0.15.0
 */
export async function discoveryFetch(
  discovery: Pick<IServiceDiscovery, 'pick' | 'report'>,
  serviceName: string,
  path?: string,
  init?: RequestInit,
): Promise<Response> {
  const instance = await discovery.pick(serviceName);
  if (instance === null) {
    throw withHttpStatusHint(
      new DiscoveryUnavailableError(`Service '${serviceName}' has no instance to call.`),
      {
        status: 503,
        title: 'Service Unavailable',
        detail: 'A service this request needs has no available instance.',
      },
    );
  }
  // Built before the call: a method or header `fetch` refuses is the caller's
  // mistake and says nothing about the instance.
  const request = new Request(instanceUrl(instance, path), init);
  let response: Response;
  try {
    response = await fetch(request);
  } catch (error) {
    const outcome = breakerOutcomeOf(error, { signal: init?.signal ?? undefined });
    if (outcome === 'failure') discovery.report(instance, 'failure');
    if (!init?.signal?.aborted && error instanceof Error && httpStatusHintOf(error) === undefined) {
      const fault = toBackendFault(error, 'discoveryFetch');
      if (fault !== undefined) {
        try {
          withHttpStatusHint(
            error,
            fault.name === 'BackendUnavailableError'
              ? {
                  status: 503,
                  title: 'Service Unavailable',
                  detail: 'The upstream service could not be reached.',
                }
              : {
                  status: 504,
                  title: 'Gateway Timeout',
                  detail: 'The upstream service did not complete its answer.',
                },
          );
        } catch {
          // The original rejection still reaches the caller.
        }
      }
    }
    throw error;
  }
  discovery.report(instance, response.status >= 500 ? 'failure' : 'success');
  return response;
}
