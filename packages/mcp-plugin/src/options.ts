/** Validated MCP options and declarations. @module */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import { McpPluginConfigurationError } from './errors.ts';
import { VERSION } from './version.ts';

/** One explicitly exposed route; its hints come from the route and from `readOnly` and `destructive`.
 * @since 0.12.0
 */
export interface McpToolDeclaration {
  /** Case-sensitive tool name (1–64 ASCII letters, digits, underscores, dots or hyphens). */
  readonly name: string;
  /** Model-facing description. */
  readonly description: string;
  /** Optional display title. */
  readonly title?: string;
  /** Exact method and registered route pattern. */
  readonly route: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    readonly path: string;
  };
  /** Declares a POST/PATCH operation safe to repeat without idempotency middleware. */
  readonly repeatable?: true;
  /**
   * Hint for the model that the tool only reads and changes nothing. It
   * restricts nothing, and `true` lets a POST or PATCH route be a tool without
   * `repeatable` or idempotency middleware. When omitted, the hint defaults to true for GET tools
   * whose `destructive` is not true, and to false otherwise.
   * @since 0.15.0
   */
  readonly readOnly?: boolean;
  /**
   * Hint for the model that the tool may destroy or irreversibly change data.
   * It enforces nothing. When omitted, the hint is not advertised.
   * @since 0.15.0
   */
  readonly destructive?: boolean;
}

/** Options for the stateless MCP endpoint.
 * @since 0.12.0
 */
export interface McpPluginOptions {
  /** Optional explicit declarations, merged with route markers at bootstrap. */
  readonly tools?: readonly McpToolDeclaration[];
  /** Endpoint path, default `/mcp`. */
  readonly path?: string;
  /** Server identity, default `setu-mcp` and the package version. */
  readonly serverInfo?: { readonly name: string; readonly version: string };
  /** Instructions exposed to clients. */
  readonly instructions?: string;
  /** Permitted absolute HTTP(S) browser origins, including same-origin UIs. */
  readonly allowedOrigins?: readonly string[];
  /** Legacy client posture, default `stateless`. */
  readonly legacy?: 'stateless' | 'reject';
  /** Maximum inner response bytes: a positive integer up to 64 MiB, default 1 MiB. */
  readonly maxResultBytes?: number;
  /** Per-call deadline in milliseconds: 1–600000, default 30000. */
  readonly timeoutMs?: number;
}

/** Upper bound on `maxResultBytes` (64 MiB). */
const MAX_RESULT_BYTES_LIMIT = 64 * 1024 * 1024;

/** Internal defaults resolved once at construction. */
export type ResolvedOptions = Required<Omit<McpPluginOptions, 'instructions'>> &
  Pick<McpPluginOptions, 'instructions'>;

/** Plain record guard shared by schema and wire boundary readers. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A tool name's grammar, the same one the endpoint's discovery publishes. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The title, `repeatable`, `readOnly` and `destructive` checks a route marker
 * and a plugin tool declaration share: a present member must have the type
 * its declaration gives it, so an ill-typed one is refused at start instead
 * of being read as absent later.
 *
 * @param tool - The declaration or marker, as a plain record
 * @param refuse - The refusal used by every other tool check
 */
function checkMcpToolMarkerFields(
  tool: Record<string, unknown>,
  refuse: (message: string) => never,
): void {
  const title: unknown = tool.title;
  if (title !== undefined && typeof title !== 'string')
    refuse(`Invalid MCP title; received ${describeValueKind(title)}.`);
  if (tool.repeatable !== undefined && tool.repeatable !== true)
    refuse(
      `MCP repeatable must be true when present; received ${describeValueKind(tool.repeatable)}.`,
    );
  if (tool.readOnly !== undefined && typeof tool.readOnly !== 'boolean')
    refuse(
      'MCP readOnly must be true or false when present; received ' +
        `${describeValueKind(tool.readOnly)}.`,
    );
  if (tool.destructive !== undefined && typeof tool.destructive !== 'boolean')
    refuse(
      'MCP destructive must be true or false when present; received ' +
        `${describeValueKind(tool.destructive)}.`,
    );
  if (tool.readOnly === true && tool.destructive === true)
    refuse('MCP readOnly and destructive cannot both be true.');
}

/**
 * Validates the `mcpTool()` argument with the plugin's own tool checks, so a
 * promise or a member of the wrong type is refused at registration instead of
 * being branded as a marker that `mcpToolMetadataOf` then reads as absent. A
 * well-typed value that breaks a rule (a name outside the grammar, a blank
 * description) is left to discovery, whose refusal names the route.
 *
 * @param meta - The metadata as given, before TypeScript's own refusal
 * @throws {McpPluginConfigurationError} Naming the first mistyped member
 * @since 0.15.0
 */
export function validateMcpToolMarker(meta: unknown): void {
  const refuse = (message: string): never => {
    throw new McpPluginConfigurationError(message);
  };
  if (!isRecord(meta) || typeof (meta as { readonly then?: unknown }).then === 'function') {
    // A thenable is refused like the plugin's own object checks refuse one: the
    // awaited value, not the promise, is the metadata.
    refuse(`Invalid MCP tool metadata; received ${describeValueKind(meta)}.`);
  } else {
    if (meta.name !== undefined && typeof meta.name !== 'string') {
      refuse(`Invalid MCP tool name; received ${describeValueKind(meta.name)}.`);
    }
    if (meta.description !== undefined && typeof meta.description !== 'string') {
      refuse(`MCP description must be non-empty; received ${describeValueKind(meta.description)}.`);
    }
    checkMcpToolMarkerFields(meta, refuse);
  }
}

/**
 * Checks `allowedOrigins` and answers the checked copy, which the resolved
 * options freeze. Each entry is read once, stopping at the first one that is
 * not a permitted origin.
 *
 * @param origins - The option as given
 * @param fail - The refusal used by every other option check
 * @returns The checked copy
 */
function checkedOrigins(origins: unknown, fail: (message: string) => never): readonly string[] {
  const list: unknown = origins === undefined ? [] : origins;
  if (!Array.isArray(list)) {
    fail(`Invalid MCP allowedOrigins; received ${describeValueKind(list)}.`);
  }
  const checked: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const origin: unknown = Object.hasOwn(list, index) ? list[index] : undefined;
    try {
      const url = new URL(origin as string);
      if (
        typeof origin !== 'string' ||
        !['http:', 'https:'].includes(url.protocol) ||
        url.origin !== origin
      )
        fail(`Invalid MCP origin; received ${describeValueKind(origin)}.`);
    } catch {
      fail(`Invalid MCP origin; received ${describeValueKind(origin)}.`);
    }
    checked.push(origin);
  }
  return checked;
}

/** Refuses malformed options before any routes are registered. */
export function resolveOptions(options: McpPluginOptions): ResolvedOptions {
  const fail = (message: string): never => {
    throw new McpPluginConfigurationError(message);
  };
  optionChecks('mcp-plugin', {
    error: (message) => new McpPluginConfigurationError(message),
  }).required.object('options', options);
  const path = options.path === undefined ? '/mcp' : options.path;
  const validPath = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.startsWith('/') &&
    !/[?#\s]/.test(value) &&
    !value.startsWith('//');
  if (!validPath(path))
    fail(`MCP path must be an absolute route path; received ${describeValueKind(path)}.`);
  // No trailing slash: the router lets `/x/` also reach a route registered as `/x`, so an endpoint
  // at `/mcp/` could share its request path with an application `POST /mcp`. The form-CSRF exemption
  // marker matches the endpoint's exact path; without a trailing slash that path can only reach this
  // plugin's own static route (a second static `POST` route there is a duplicate registration).
  if (path.length > 1 && path.endsWith('/')) fail('MCP path must not end with a slash.');
  const declarations = options.tools === undefined ? [] : options.tools;
  if (!Array.isArray(declarations)) {
    fail(`MCP tools must be an array; received ${describeValueKind(declarations)}.`);
  }
  const names = new Set<string>();
  const tools = declarations.map((tool) => {
    const refuse = (message: string): never =>
      fail(
        isRecord(tool) && isRecord(tool.route)
          ? `${tool.route.method} ${tool.route.path}: ${message}`
          : message,
      );
    if (!isRecord(tool) || typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) {
      const kind = describeValueKind(tool);
      refuse(
        `Invalid MCP tool name; received ${kind === 'an object' ? describeValueKind(tool.name) : kind}.`,
      );
    }
    const description: unknown = tool.description;
    if (typeof description !== 'string' || description.trim().length === 0)
      refuse(`MCP description must be non-empty; received ${describeValueKind(description)}.`);
    checkMcpToolMarkerFields(tool, refuse);
    if (
      !isRecord(tool.route) ||
      !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(tool.route.method) ||
      !validPath(tool.route.path)
    )
      refuse(`Invalid MCP route; received ${describeValueKind(tool.route)}.`);
    if (names.has(tool.name)) refuse(`Duplicate MCP tool: ${tool.name}`);
    names.add(tool.name);
    if (tool.route.path === path) refuse('An MCP tool cannot bind to its own endpoint.');
    return Object.freeze({ ...tool, route: Object.freeze({ ...tool.route }) });
  });
  const serverInfo =
    options.serverInfo === undefined ? { name: 'setu-mcp', version: VERSION } : options.serverInfo;
  if (
    !isRecord(serverInfo) ||
    typeof serverInfo.name !== 'string' ||
    typeof serverInfo.version !== 'string'
  )
    fail(`Invalid MCP serverInfo; received ${describeValueKind(options.serverInfo)}.`);
  if (options.instructions !== undefined && typeof options.instructions !== 'string')
    fail(`Invalid MCP instructions; received ${describeValueKind(options.instructions)}.`);
  const legacy = options.legacy === undefined ? 'stateless' : options.legacy;
  if (legacy !== 'stateless' && legacy !== 'reject') {
    fail(`Invalid MCP legacy mode; received ${describeValueKind(legacy)}.`);
  }
  const maxResultBytes =
    options.maxResultBytes === undefined ? 1024 * 1024 : options.maxResultBytes;
  // Capped so a large value cannot quietly make the read unbounded (§8a.6).
  if (
    !Number.isSafeInteger(maxResultBytes) ||
    maxResultBytes <= 0 ||
    maxResultBytes > MAX_RESULT_BYTES_LIMIT
  )
    fail(`Invalid MCP maxResultBytes; received ${describeValueKind(maxResultBytes)}.`);
  const timeoutMs = options.timeoutMs === undefined ? 30000 : options.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000)
    fail(`Invalid MCP timeoutMs; received ${describeValueKind(timeoutMs)}.`);
  const allowedOrigins = checkedOrigins(options.allowedOrigins, fail);
  return Object.freeze({
    tools: Object.freeze(tools),
    path,
    serverInfo: Object.freeze({ ...serverInfo }),
    legacy,
    maxResultBytes,
    timeoutMs,
    allowedOrigins: Object.freeze(allowedOrigins),
    ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
  });
}
