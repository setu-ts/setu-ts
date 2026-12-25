/**
 * The header of an API-key security scheme, which a document can also list as
 * a parameter so that API tools show a field for it.
 *
 * @module
 */
import type { SecurityRequirement } from '@setu-ts/common';
import { OpenApiDocumentOptionsError } from '../errors.ts';
import type { OpenApiParameter } from './openapi-generator.ts';

/** Names OpenAPI 3.1 tells tools to ignore as header parameters. */
export const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  'accept',
  'content-type',
  'authorization',
]);

/**
 * The header a security scheme reads its API key from.
 *
 * @param scheme - The security scheme object
 * @returns The header name, or `undefined` for any other kind of scheme
 */
function apiKeyHeader(scheme: unknown): string | undefined {
  const { type, in: place, name } = (scheme ?? {}) as Record<string, unknown>;
  return type === 'apiKey' && place === 'header' && typeof name === 'string' ? name : undefined;
}

/**
 * Refuses `deriveSecurity.headerParameter` for a scheme that has no header a
 * parameter can name.
 *
 * @param document - How the message names the document
 * @param securitySchemes - The document's effective schemes
 * @param derive - The document's effective `deriveSecurity`
 * @throws {OpenApiDocumentOptionsError} reason `document-security`
 */
export function validateHeaderParameter(
  document: string,
  securitySchemes: Readonly<Record<string, unknown>> | undefined,
  derive: { readonly scheme: string; readonly headerParameter?: boolean } | undefined,
): void {
  if (derive?.headerParameter !== true) return;
  const header = apiKeyHeader(securitySchemes?.[derive.scheme]);
  if (header !== undefined && !RESERVED_HEADER_NAMES.has(header.toLowerCase())) return;
  const problem =
    header === undefined
      ? `is not declared as an apiKey scheme with in: 'header' and a name`
      : `reads the header ${header}, which OpenAPI tells tools to ignore as a parameter`;
  throw new OpenApiDocumentOptionsError(
    'document-security',
    `${document}: deriveSecurity.headerParameter needs an API-key header, and the scheme ` +
      `'${derive.scheme}' ${problem}. Name another scheme, or leave headerParameter out.`,
  );
}

/**
 * The API-key headers an operation's requirement names, as optional parameters.
 *
 * @param security - The operation's own requirement
 * @param securitySchemes - The document's schemes
 * @param declared - The operation's other parameters; one of the same name wins
 * @returns The parameters, possibly none
 */
export function apiKeyHeaderParameters(
  security: readonly SecurityRequirement[],
  securitySchemes: Readonly<Record<string, unknown>> | undefined,
  declared: readonly OpenApiParameter[],
): OpenApiParameter[] {
  const taken = new Set([
    ...RESERVED_HEADER_NAMES,
    ...declared.filter((p) => p.in === 'header').map((p) => p.name.toLowerCase()),
  ]);
  const parameters: OpenApiParameter[] = [];
  for (const scheme of security.flatMap((requirement) => Object.keys(requirement))) {
    const name = apiKeyHeader(securitySchemes?.[scheme]);
    if (name === undefined || taken.has(name.toLowerCase())) continue;
    taken.add(name.toLowerCase());
    parameters.push({ name, in: 'header', required: false, schema: { type: 'string' } });
  }
  return parameters;
}
