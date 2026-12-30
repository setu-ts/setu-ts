/** Compiles immutable route bindings once after registration. @module */
import {
  idempotencyMetadataOf,
  responseMetadataOf,
  securityMetadataOf,
  validationMetadataOf,
} from '@setu-ts/common';
import type { RouteInfo } from '@setu-ts/common';
import { McpPluginConfigurationError } from '../errors.ts';
import type { McpToolDeclaration } from '../options.ts';
import { isRecord } from '../options.ts';
import { mergeInput, toJsonSchema } from './json-schema.ts';
import type { InputSchema, JsonSchema } from './json-schema.ts';

/** Everything needed by a request; no route metadata is read at call time. */
export interface CompiledTool extends InputSchema {
  readonly declaration: McpToolDeclaration;
  readonly outputSchema?: JsonSchema;
  /** The sole declared 2xx status whose schema supplies `outputSchema`. */
  readonly outputStatus?: number;
  readonly outputValidator?: { safeParse(value: unknown): { readonly success: boolean } };
  readonly idempotent: boolean;
  /** Header the route reads its idempotency key from; set when `idempotent`. */
  readonly idempotencyKeyHeader?: string;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly idempotentHint: boolean;
    readonly destructiveHint?: boolean;
  };
  readonly authenticated: boolean;
  readonly requiredScopes: readonly string[];
}

/** Recursively freezes JSON schema data without freezing application-owned Zod schemas. */
function freezeSchema(schema: JsonSchema): JsonSchema {
  const copy = JSON.parse(JSON.stringify(schema)) as JsonSchema;
  const freeze = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  freeze(copy);
  return copy;
}

/** Binds declarations to exact registered patterns and derives their security and schemas. */
export function compileTools(
  declarations: readonly McpToolDeclaration[],
  routes: readonly RouteInfo[],
): readonly CompiledTool[] {
  return Object.freeze(
    declarations.map((declaration) => {
      try {
        const route = routes.find(
          (entry) =>
            entry.method === declaration.route.method && entry.path === declaration.route.path,
        );
        if (route === undefined) throw new McpPluginConfigurationError('MCP route not registered.');
        const brands = new Map<string, unknown>();
        let idempotent = false;
        let idempotencyKeyHeader: string | undefined;
        let unsuppliableKey = false;
        let authenticated = false;
        const scopes = new Set<string>();
        for (const middleware of route.definition.middleware ?? []) {
          const validation = validationMetadataOf(middleware);
          if (validation !== undefined) brands.set(validation.target, validation.schema);
          const idempotency = idempotencyMetadataOf(middleware);
          if (idempotency !== undefined) {
            idempotent = true;
            if (idempotency.keyHeader === undefined) unsuppliableKey = true;
            else idempotencyKeyHeader = idempotency.keyHeader;
          }
          const security = securityMetadataOf(middleware);
          authenticated ||= security?.authenticated === true;
          for (const scope of security?.scopes ?? []) scopes.add(scope);
        }
        const method = declaration.route.method;
        // A body-field or function key source cannot be filled by the derived key,
        // so a retry would run the handler again: refuse rather than lose safety.
        if (unsuppliableKey)
          throw new McpPluginConfigurationError(
            'MCP cannot supply a body-field or function idempotency key.',
          );
        if (idempotent && !authenticated)
          throw new McpPluginConfigurationError(
            'MCP idempotency requires an authenticating security brand.',
          );
        if (['POST', 'PUT', 'PATCH'].includes(method) && !brands.has('body'))
          throw new McpPluginConfigurationError('MCP body validation required.');
        if (
          ['POST', 'PATCH'].includes(method) &&
          !idempotent &&
          declaration.repeatable !== true &&
          declaration.readOnly !== true
        )
          throw new McpPluginConfigurationError('MCP retry safety required.');
        const input = mergeInput(route.path, brands);
        const declared = route.definition.schema?.response;
        const successStatuses =
          declared === undefined
            ? []
            : Object.keys(declared)
                .map((key) => Number(key))
                .filter((status) => Number.isInteger(status) && status >= 200 && status < 300);
        // A handler that names another success status never answers with the declared result.
        const handlerStatus = responseMetadataOf(route.definition.handler)?.status;
        const status =
          successStatuses.length === 1 &&
          (handlerStatus ?? successStatuses[0]) === successStatuses[0]
            ? successStatuses[0]
            : undefined;
        const response = status === undefined ? undefined : declared?.[status];
        // A response may name its body through a `content` arm (M143l §3.1)
        // rather than a top-level `schema`; the `application/json` arm's schema
        // is the tool's output in that case.
        const content =
          isRecord(response) && isRecord(response.content) ? response.content : undefined;
        const output =
          isRecord(response) && 'schema' in response
            ? response.schema
            : content !== undefined
              ? ((content['application/json'] as { schema?: unknown } | undefined)?.schema ??
                response)
              : response;
        let outputSchema: JsonSchema | undefined;
        if (
          isRecord(output) &&
          typeof output.toJSONSchema === 'function' &&
          typeof output.safeParse === 'function'
        ) {
          try {
            const converted = toJsonSchema(output, 'output');
            if (converted.type === 'object') outputSchema = freezeSchema(converted);
          } catch {
            // Only representable Zod object schemas supply outputSchema (§3.2).
            outputSchema = undefined;
          }
        }
        return Object.freeze({
          ...input,
          schema: freezeSchema(input.schema),
          declaration,
          idempotent,
          ...(idempotencyKeyHeader === undefined ? {} : { idempotencyKeyHeader }),
          authenticated,
          requiredScopes: Object.freeze([...scopes].sort()),
          annotations: Object.freeze({
            readOnlyHint:
              declaration.readOnly ?? (method === 'GET' && declaration.destructive !== true),
            idempotentHint:
              ['GET', 'PUT', 'DELETE'].includes(method) ||
              idempotent ||
              declaration.repeatable === true ||
              declaration.readOnly === true,
            ...(declaration.destructive === undefined
              ? {}
              : { destructiveHint: declaration.destructive }),
          }),
          ...(outputSchema === undefined || status === undefined
            ? {}
            : {
                outputSchema,
                outputStatus: status,
                outputValidator: output as { safeParse(value: unknown): { success: boolean } },
              }),
        });
      } catch (error) {
        if (error instanceof McpPluginConfigurationError) {
          throw new McpPluginConfigurationError(
            `${declaration.route.method} ${declaration.route.path} ` +
              `(${declaration.name}): ${error.message}`,
            { cause: error },
          );
        }
        throw error;
      }
    }),
  );
}
