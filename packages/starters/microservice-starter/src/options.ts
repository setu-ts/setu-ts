/**
 * @module
 */
import type { RestStarterOptions } from '@setu-ts/rest-starter';
import type { MessagingPluginOptions } from '@setu-ts/messaging-plugin';
import type { QueuePluginOptions } from '@setu-ts/queue-plugin';
import type { ResiliencePluginOptions } from '@setu-ts/resilience-plugin';
import type { TelemetryPluginOptions } from '@setu-ts/telemetry-plugin';

/**
 * Options for {@linkcode createMicroserviceApp}. Extends {@linkcode RestStarterOptions}
 * with microservice-specific arms. Omitted plugins use their defaults.
 *
 * @see {@linkcode MicroserviceStarterOptions}
 */
export interface MicroserviceStarterOptions extends RestStarterOptions {
  /**
   * Configuration for {@linkcode MessagingPlugin}, which this tier always
   * registers — unlike the gated arms inherited from
   * {@linkcode RestStarterOptions}, omitting this does not skip the plugin.
   * Omitted (or `null`, which is treated as absent) → the memory broker default.
   */
  messaging?: MessagingPluginOptions;
  /**
   * Configuration for {@linkcode QueuePlugin}, which this tier always
   * registers. Omitted (or `null`, which is treated as absent) → the memory
   * adapter default.
   */
  queue?: QueuePluginOptions;
  /**
   * Configuration for {@linkcode ResiliencePlugin}, which this tier always
   * registers. Omitted (or `null`, which is treated as absent) → plugin defaults.
   */
  resilience?: ResiliencePluginOptions;
  /**
   * Configuration for {@linkcode TelemetryPlugin}, which this tier always
   * registers. Omitted (or `null`, which is treated as absent) → a
   * `NoopTelemetryService`, since no exporter is configured.
   */
  telemetry?: TelemetryPluginOptions;
}
