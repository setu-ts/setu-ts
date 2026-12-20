/**
 * Media type negotiation for GraphQL responses.
 *
 * @module
 */
import { acceptsMediaType } from '@setu-ts/common';

/**
 * Content type for GraphQL JSON responses.
 */
export const CONTENT_TYPE_JSON = 'application/json; charset=utf-8';

/**
 * Content type for GraphQL response media type.
 */
export const CONTENT_TYPE_GRAPHQL = 'application/graphql-response+json; charset=utf-8';

/**
 * Negotiate the response content type based on the Accept header.
 *
 * The GraphQL-over-HTTP rule is kept: when the client names
 * `application/graphql-response+json`, answer with it; otherwise answer JSON.
 * Common's parser decides, so a wildcard does not select it and `q=0` (or an
 * invalid q) refuses it, exactly as for every other explicit check.
 *
 * @param accept - The Accept header value
 * @returns 'graphql-response' if application/graphql-response+json is preferred, 'json' otherwise
 */
export function negotiateGraphqlMediaType(accept: string | null): 'graphql-response' | 'json' {
  return acceptsMediaType(accept, 'application/graphql-response+json', { explicit: true })
    ? 'graphql-response'
    : 'json';
}
