/**
 * Startup compilation of declared response schemas.
 *
 * Runs once, after every plugin has registered and the bootstrap hooks have
 * run, and installs one precomputed shaper per route that declares an
 * enforceable schema. Nothing is compiled or unwrapped per request. The same
 * function compiles a route registered AFTER start, at its registration.
 *
 * @module
 */
import { jsonSchemaOf } from '@setu-ts/common';
import type { CompiledResponseSchema, ILogger, IResponseSchemaService } from '@setu-ts/common';
import { ResponseSchemaError } from '@setu-ts/common';

import type { RouteEntry } from '../router/router.ts';
import type { ResponseShaper } from '../context/response.ts';
import { withLeadingSlash } from '../router/route-matcher.ts';

/**
 * A route declared an enforceable response schema but no `RESPONSE_SCHEMA`
 * provider is registered, so the guarantee could not hold.
 *
 * @since 0.14.0
 */
export class ResponseSchemaProviderMissingError extends Error {
  /**
   * @param route - The route, as `METHOD path`
   * @param status - The first status whose schema can be enforced
   */
  constructor(route: string, status: number) {
    super(
      `Route '${route}' declares a response schema for status ${status}, but no ` +
        `'response-schema' capability is registered. Register ValidationPlugin to enforce it, ` +
        `or remove the declaration.`,
    );
    this.name = 'ResponseSchemaProviderMissingError';
  }
}

/**
 * How many documentation-only entries one warn line names before it summarizes
 * the rest as a count.
 */
const WARN_CAP = 20;

const UNDECLARED = Symbol('undeclared success response');

/**
 * Unwraps a declared response value to the schema it documents.
 *
 * A branded JSON Schema is documentation only and never enforced. A
 * `{ schema?, description?, headers?, content? }` wrapper (the
 * `RouteResponseDocumentation` shape) gives its `schema`; a wrapper without one
 * is documentation only. Every other value is a candidate schema, which
 * {@linkcode IResponseSchemaService.compile} then judges.
 *
 * @param value - The declared response value
 * @returns The candidate schema, or `undefined` when the value only documents
 */
function unwrapDeclaredResponse(value: unknown): unknown | undefined {
  if (typeof value !== 'object' || value === null) return value;
  if (jsonSchemaOf(value) !== undefined) return undefined;
  if (typeof (value as { toJSONSchema?: unknown }).toJSONSchema === 'function') return value;
  const wrapper =
    Object.hasOwn(value, 'schema') ||
    Object.hasOwn(value, 'description') ||
    Object.hasOwn(value, 'headers') ||
    Object.hasOwn(value, 'content');
  if (!wrapper) return value;
  const schema = (value as { schema?: unknown }).schema;
  return schema === undefined ? undefined : unwrapDeclaredResponse(schema);
}

/**
 * Whether a declared response is a wrapper that names no schema at all, neither
 * its own nor under a media type. There is nothing to enforce, so the start
 * warning leaves it out.
 *
 * @param value - The declared response value
 * @returns `true` for a description, headers or raw media types alone
 */
function declaresNoSchema(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || jsonSchemaOf(value) !== undefined) {
    return false;
  }
  const wrapper = value as { schema?: unknown; content?: unknown };
  if (wrapper.schema !== undefined) return false;
  if (Object.hasOwn(value, 'content')) {
    return Object.values(wrapper.content ?? {}).every(
      (media) => (media as { schema?: unknown } | null)?.schema === undefined,
    );
  }
  return Object.hasOwn(value, 'description') || Object.hasOwn(value, 'headers');
}

/**
 * Whether a candidate value exposes the validator's `safeParse` seam.
 *
 * Used only when no provider is registered, to decide between a start refusal
 * (a value that COULD be enforced) and a warning (documentation only).
 *
 * @param value - The unwrapped candidate
 * @returns `true` for a schema a validator could parse
 */
function isParseable(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { safeParse?: unknown }).safeParse === 'function'
  );
}

/**
 * Builds the per-route shaper from its compiled schemas.
 *
 * A failure or a throwing schema becomes a {@linkcode ResponseSchemaError}
 * whose message names the route and status only. The builder also re-checks
 * a staged body at a success status that requires a declaration.
 *
 * @param route - The route, as `METHOD path`
 * @param schemas - Compiled schemas keyed by status
 * @returns The shaper dispatch installs
 */
function buildShaper(
  route: string,
  schemas: ReadonlyMap<number, CompiledResponseSchema | typeof UNDECLARED>,
): ResponseShaper {
  const shaper = (status: number, body: unknown): unknown => {
    const compiled = schemas.get(status);
    if (compiled === undefined) return body;
    if (compiled === UNDECLARED) {
      throw new ResponseSchemaError(route, status, [], {
        cause: new Error(
          `Status ${status} has no declared response. Declare it in schema.response.`,
        ),
      });
    }
    let result;
    try {
      result = compiled.shape(body);
    } catch (cause) {
      throw new ResponseSchemaError(route, status, [], { cause });
    }
    if (!result.success) {
      throw new ResponseSchemaError(route, status, result.error);
    }
    return result.value;
  };
  return Object.assign(shaper, { declares: (status: number): boolean => schemas.has(status) });
}

/**
 * Compiles every declared response schema and installs a shaper per route.
 *
 * Schemas that only document are named in ONE `warn` line at the end,
 * listing `METHOD path status` entries (capped at the first 20 plus a count),
 * so a start log carries one row per concern rather than one per schema.
 *
 * @param routes - Every registered route entry
 * @param service - The `RESPONSE_SCHEMA` provider, or `undefined`
 * @param logger - The application logger, when one is registered
 * @throws {ResponseSchemaProviderMissingError} When an enforceable schema is
 *   declared and no provider is registered
 * @since 0.14.0
 */
export function prepareRouteResponseSchemas(
  routes: readonly RouteEntry[],
  service: IResponseSchemaService | undefined,
  logger: ILogger | undefined,
): void {
  const unenforced: Array<{ readonly route: string; readonly status: number }> = [];
  for (const entry of routes) {
    const declared = entry.definition.schema?.response;
    if (declared === undefined) continue;
    const route = `${entry.method} ${withLeadingSlash(entry.pattern)}`;
    const schemas = new Map<number, CompiledResponseSchema | typeof UNDECLARED>();
    let declaresSuccess = false;
    for (const [key, value] of Object.entries(declared)) {
      const status = Number(key);
      if (status >= 200 && status <= 299 && String(status) === key && Number.isInteger(status)) {
        declaresSuccess = true;
      }
      const candidate = unwrapDeclaredResponse(value);
      if (candidate === undefined) {
        if (!declaresNoSchema(value)) unenforced.push({ route, status });
        continue;
      }
      if (service === undefined) {
        if (isParseable(candidate)) {
          throw new ResponseSchemaProviderMissingError(route, status);
        }
        unenforced.push({ route, status });
        continue;
      }
      const compiled = service.compile(candidate);
      if (compiled === undefined) {
        unenforced.push({ route, status });
        continue;
      }
      schemas.set(status, compiled);
    }
    if (schemas.size > 0) {
      if (declaresSuccess) {
        for (let status = 200; status <= 299; status++) {
          if (!Object.hasOwn(declared, status)) schemas.set(status, UNDECLARED);
        }
      }
      entry.shapeResponse = buildShaper(route, schemas);
    }
  }
  if (unenforced.length === 0 || logger === undefined) return;
  const listed = unenforced.slice(0, WARN_CAP);
  const overflow = unenforced.length - listed.length;
  logger.warn(
    `Response schemas that cannot be enforced (documentation only): ` +
      `${listed.map((entry) => `${entry.route} ${entry.status}`).join(', ')}` +
      (overflow > 0 ? ` (and ${overflow} more)` : '') +
      `.`,
    { unenforced: listed },
  );
}
