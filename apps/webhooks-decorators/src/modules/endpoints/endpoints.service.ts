/**
 * Webhook endpoints: registration, secret rotation, and the listing that
 * never shows a secret. Secrets are generated as Standard Webhooks secrets
 * (`whsec_` + base64) and stored as encrypted fields — the store holds
 * ciphertext, every read here is plaintext through the repository.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IMultiTenancyService, IRuntimeServices } from '@setu-ts/common';
import type { ITenantRepository } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import type { IDatabaseService, IUnitOfWork, TransactionOptions } from '@setu-ts/database-plugin';
import { badRequest, conflict, notFound } from '@setu-ts/exceptions';
import { ROTATION_WINDOW_MS, WEBHOOK_SECRET_MESSAGE, isUsableWebhookSecret } from '../config.ts';
import { ENDPOINTS_ENTITY } from '../entities.ts';
import type { WebhookEndpoint } from '../entities.ts';
import type { CreateEndpointBody } from './endpoints.schemas.ts';
import type { EndpointResponse } from './endpoints.schemas.ts';

/** What the endpoint routes read and write. */
export interface EndpointDeps {
  readonly db: IDatabaseService;
  readonly tenancy: IMultiTenancyService;
  readonly runtime: IRuntimeServices;
}

/** Resolves the endpoint dependencies once, from the service registry. */
export function endpointDeps(services: IServiceRegistry): EndpointDeps {
  return {
    db: services.get(CAPABILITIES.DATABASE),
    tenancy: services.get(CAPABILITIES.MULTI_TENANCY),
    runtime: services.get(CAPABILITIES.RUNTIME),
  };
}

/** The endpoint repository of one tenant. */
export function endpointsOf(
  deps: EndpointDeps,
  tenantId: string,
): ITenantRepository<WebhookEndpoint, string> {
  return deps.tenancy.getRepositoryFor<WebhookEndpoint>(tenantId, ENDPOINTS_ENTITY);
}

/** The endpoint as the list returns it — no secret field, ever. */
export function toEndpointResponse(endpoint: WebhookEndpoint): EndpointResponse {
  return {
    id: endpoint.id,
    url: endpoint.url,
    status: endpoint.status,
    disabledReason: endpoint.disabledReason,
    failureCount: endpoint.failureCount,
    previousSecretUntil: endpoint.previousSecretUntil,
    createdAt: endpoint.createdAt,
  };
}

/**
 * A `whsec_` secret the signing library accepts: 32 random bytes, base64.
 *
 * @param runtime - The runtime, for the random bytes
 * @returns The encoded secret
 */
export function generateSecret(runtime: IRuntimeServices): string {
  let binary = '';
  for (const byte of runtime.randomBytes(32)) binary += String.fromCharCode(byte);
  return `whsec_${btoa(binary)}`;
}

/**
 * Refuses anything the signing library could not use, before a row exists.
 *
 * @param url - The endpoint URL
 * @param secret - The pre-shared secret, when the operator brought one
 * @param runtime - The runtime, for the generated secret
 * @returns The accepted secret
 * @throws {HttpError} 400 for a non-`http:`/`https:` URL, an unparseable URL,
 *   or a secret the library rejects
 */
function acceptSecretOrThrow(
  url: string,
  secret: string | undefined,
  runtime: IRuntimeServices,
): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw badRequest('url must be an absolute URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest(`url must be an http: or https: URL, got '${parsed.protocol}'.`);
  }
  if (secret === undefined) return generateSecret(runtime);
  // The route schema refines through the same helper, so this is the direct
  // call path; the message is the shared one.
  if (!isUsableWebhookSecret(secret)) throw badRequest(`secret must be ${WEBHOOK_SECRET_MESSAGE}.`);
  return secret;
}

/**
 * Registers an endpoint for the tenant. No address check happens here — the
 * guarded fetch checks the address at send time, where it counts.
 *
 * @param deps - The resolved endpoint dependencies
 * @param tenantId - The tenant resolved for the request
 * @param body - The validated request body
 * @returns The stored endpoint, whose `secret` the caller shows once
 */
export function createEndpoint(
  deps: EndpointDeps,
  tenantId: string,
  body: CreateEndpointBody,
): Promise<WebhookEndpoint> {
  const secret = acceptSecretOrThrow(body.url, body.secret, deps.runtime);
  return endpointsOf(deps, tenantId).create({
    id: deps.runtime.uuid(),
    tenantId,
    url: body.url,
    secret,
    previousSecret: '',
    previousSecretUntil: 0,
    status: 'enabled' as const,
    disabledReason: '' as const,
    failureCount: 0,
    createdAt: deps.runtime.now(),
  });
}

/**
 * The read-check-write-recheck of one rotation runs in a serializable
 * transaction, so two concurrent rotations cannot interleave their reads and
 * writes: on the memory database they run one at a time, and on a real
 * database a concurrent change aborts the loser instead of silently winning.
 */
export const ROTATION_CHANGE: TransactionOptions = Object.freeze({ isolation: 'serializable' });

/**
 * Rotates an endpoint's secret: the new one signs from now, the old one keeps
 * signing (and verifying) for the rotation window. A second rotation while a
 * previous secret is still inside its window is refused — the window is the
 * promise the JSDoc makes, and honouring it means every secret ever shown
 * keeps working for its full 24 hours.
 *
 * @param deps - The resolved endpoint dependencies
 * @param tenantId - The tenant resolved for the request
 * @param endpointId - The endpoint to rotate
 * @returns The stored endpoint, whose `secret` is the NEW one, shown once
 * @throws {HttpError} 404 when the id is not this tenant's endpoint
 * @throws {HttpError} 409 while a previous secret is still inside its
 *   rotation window, or when a concurrent rotation won the write — retry from
 *   the current secret
 */
export async function rotateEndpoint(
  deps: EndpointDeps,
  tenantId: string,
  endpointId: string,
): Promise<WebhookEndpoint> {
  const now = deps.runtime.now();
  const rotated = await deps.db.transaction(async (uow: IUnitOfWork) => {
    const endpoints = deps.tenancy.getRepositoryFor<WebhookEndpoint>(
      tenantId,
      ENDPOINTS_ENTITY,
      uow,
    );
    const existing = await endpoints.findById(endpointId);
    if (existing === null) return null;
    if (existing.previousSecretUntil > now) {
      throw conflict(
        'Endpoint already has a previous secret inside its 24 h rotation window; rotate again after it expires.',
      );
    }
    const updated = await endpoints.update(endpointId, {
      secret: generateSecret(deps.runtime),
      previousSecret: existing.secret,
      previousSecretUntil: now + ROTATION_WINDOW_MS,
    });
    // Conditional on the secret this rotation read: if a concurrent rotation
    // won, the row no longer carries what we read, and handing out our new
    // secret would show one that never signs.
    const reread = updated === null ? null : await endpoints.findById(endpointId);
    if (updated === null || reread === null || reread.secret !== updated.secret) {
      throw conflict('Endpoint was rotated concurrently; retry from the current secret.');
    }
    return reread;
  }, ROTATION_CHANGE);
  if (rotated === null) throw notFound('Endpoint not found.');
  return rotated;
}

/**
 * Lists the tenant's endpoints, newest first, without secrets.
 *
 * @param deps - The resolved endpoint dependencies
 * @param tenantId - The tenant resolved for the request
 * @returns The endpoints as the routes return them
 */
export async function listEndpoints(
  deps: EndpointDeps,
  tenantId: string,
): Promise<EndpointResponse[]> {
  const all = await endpointsOf(deps, tenantId).findAll();
  return all
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toEndpointResponse);
}
