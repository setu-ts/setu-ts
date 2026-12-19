import { createCapabilityToken } from '@setu-ts/common';

/**
 * The per-application per-tool rate limiter.
 *
 * A decorator argument is built once when the class is defined, so it would be
 * shared by every application in one process; the limiter is therefore a
 * service value. `DecoratorPlugin` resolves this token once per application at
 * `onInit`, so each application's routes share that application's own limiter.
 */
export const TOOL_RATE_LIMIT = createCapabilityToken('mcp-tools.tool-rate-limit');

/**
 * The per-application per-principal archive budget.
 *
 * Resolved like {@linkcode TOOL_RATE_LIMIT}: one value per application, built
 * by `createApp`, so two applications never share a quota.
 */
export const ARCHIVE_QUOTA = createCapabilityToken('mcp-tools.archive-quota');
