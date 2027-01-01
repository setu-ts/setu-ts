/** Functional route opt-in for MCP discovery. @module */
import type { MiddlewareFunction, RouteMcpToolMetadata } from '@setu-ts/common';
import { withMcpToolMetadata } from '@setu-ts/common';
import { validateMcpToolMarker } from '../options.ts';

/**
 * Marks a route as an MCP tool without changing its request behavior.
 * @param meta - Tool identity and retry safety; identity defaults to route schema metadata
 * @throws {McpPluginConfigurationError} For a promise or a member of the wrong type
 * @returns A branded pass-through middleware
 * @example
 * ```typescript
 * mcpTool({ name: 'read_order', description: 'Read an order' });
 * ```
 * @since 0.12.0
 */
export function mcpTool(meta: RouteMcpToolMetadata = {}): MiddlewareFunction {
  validateMcpToolMarker(meta);
  return withMcpToolMetadata((_ctx, next) => next(), meta);
}
