/**
 * Writes how a client selects an operation's API version.
 *
 * Under the `header` and `media-type` strategies the path does not name the
 * version, so an operation that leaves it out reaches the default version or
 * is refused. This module owns the pure part; `OpenApiGenerator` calls it for
 * every operation whose version is known.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */
import { parseAcceptHeader } from '@setu-ts/common';
import type { RouteVersionSelector } from '@setu-ts/common';
import type {
  OpenApiParameter,
  OpenApiResponse,
  OpenApiResponseMediaTypeObject,
} from './openapi-generator.ts';

/**
 * The header parameter that selects a version, or nothing when the route
 * declares that header itself.
 *
 * @param name - The header the application reads the version from
 * @param version - The operation's version
 * @param declared - The parameters the operation already has
 * @returns The parameters to add, at most one
 * @since 0.15.0
 */
export function versionHeader(
  name: string,
  version: string,
  declared: readonly OpenApiParameter[],
): readonly OpenApiParameter[] {
  const wanted = name.toLowerCase();
  if (declared.some((p) => p.in === 'header' && p.name.toLowerCase() === wanted)) return [];
  return [
    {
      name,
      in: 'header',
      required: true,
      description: 'Selects the API version of this operation.',
      schema: { type: 'string', enum: [version] },
      'x-setu-api-version': true,
    },
  ];
}

/** One spelling for a media type: its name and parameters, whatever their order, case or quotes. */
function canonical(type: string): string {
  const parsed = parseAcceptHeader(type)[0];
  if (parsed === undefined) return type;
  const parameters = Object.entries(parsed.params).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([parsed.type, parsed.subtype, parameters]);
}

/** Whether a status answers with success and may carry a body. */
function mayCarryBody(status: string): boolean {
  return /^2\d\d$/.test(status) && status !== '204' && status !== '205';
}

/**
 * Appends the version parameter to every media type of the 2xx responses, and
 * returns the `Accept` value that selects the version. A 2xx that may carry a
 * body but declares no media type gets an empty `application/json`, so a tool
 * that builds `Accept` from the document sends the version too.
 *
 * @param selector - The media-type selector
 * @param version - The operation's version
 * @param responses - The operation's responses, rewritten in place
 * @param onReplaced - Told of each media type left out, because the route also
 *   declares the same one with this version
 * @returns The `Accept` value: every 2xx media type in order, or any type when
 *   the route declares none
 * @since 0.15.0
 */
export function versionMediaTypes(
  selector: Extract<RouteVersionSelector, { in: 'media-type' }>,
  version: string,
  responses: Record<string, OpenApiResponse>,
  onReplaced: (status: string, type: string, kept: string) => void,
): string {
  const suffix = `;${selector.parameter}=${version}`;
  const accepted = new Set<string>();
  let declared = false;
  for (const [status, response] of Object.entries(responses)) {
    if (!/^2\d\d$/.test(status)) continue;
    const media = Object.entries(response.content ?? {});
    if (media.length > 0) declared = true;
    else if (mayCarryBody(status)) media.push(['application/json', {}]);
    else continue;
    const content: Record<string, OpenApiResponseMediaTypeObject> = {};
    const byHand = new Map(media.map(([type]) => [canonical(type), type]));
    for (const [type, value] of media) {
      // A media type that names a version by hand keeps it.
      const parameters = parseAcceptHeader(type)[0]?.params ?? {};
      const versioned = Object.hasOwn(parameters, selector.parameter.toLowerCase())
        ? type
        : `${type}${suffix}`;
      const twin = versioned === type ? undefined : byHand.get(canonical(versioned));
      if (twin !== undefined) {
        onReplaced(status, type, twin);
        continue;
      }
      content[versioned] = value;
      accepted.add(versioned);
    }
    responses[status] = { ...response, content };
  }
  return declared ? [...accepted].join(', ') : `*/*${suffix}`;
}
