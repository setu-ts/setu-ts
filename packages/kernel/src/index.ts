/**
 * @module
 *
 * Plugin kernel: plugin registry, service registry, middleware pipeline, router,
 * and application lifecycle.
 *
 * Every export here is public API and documented in PUBLIC_API.md
 * (AI_GUIDELINES §10).
 */

export type {
  ApplicationOptions,
  IKernelApplication,
  InjectRequest,
  InjectResponse,
  KernelDiagnosticsLabelOptions,
  KernelDiagnosticsOptions,
} from './application/application.ts';

export { createApplication } from './application/application.ts';
export { StartCancelledError } from './application/start-cancelled-error.ts';
export type { VersioningStrategy } from './router/versioning.ts';
