/**
 * What the subscription and responder schematics share: the topic and queue a
 * handler reads, and the barrel that registers it.
 *
 * @module
 */
import { INGRESS_SEAM } from '../seams/ingress.ts';
import {
  MESSAGING_BARREL,
  MESSAGING_BARREL_MARKER,
  SUBSCRIPTION_SEAM,
} from '../seams/messaging.ts';
import { seamNames } from '../seams/seam-spec.ts';
import { consumerQueue } from '../utils/consumer-queue.ts';
import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';

/** The two generated message handlers. */
export type MessagingKind = 'subscription' | 'responder';

/**
 * The topic both kinds of handler read for one name.
 *
 * @param kebab - The handler's kebab-case name
 * @returns The topic
 */
export function messagingTopic(kebab: string): string {
  return `app.${kebab}.v1`;
}

/**
 * What to create on a broker that creates no topic of its own.
 *
 * @param broker - The project's broker
 * @param kind - The generated handler
 * @param kebab - Its name
 * @param service - The service's name
 * @returns The line to print
 */
export function brokerSetupNote(
  broker: 'pubsub' | 'service-bus',
  kind: MessagingKind,
  kebab: string,
  service: string,
): string {
  // Requests travel on the broker's own `rr.req.` topic, never on the plain one.
  const topic = `${kind === 'responder' ? 'rr.req.' : ''}${messagingTopic(kebab)}`;
  return broker === 'pubsub'
    ? `Pub/Sub creates the subscription but not the topic: create ${topic} before anything publishes to it.`
    : `Service Bus creates neither: create the topic ${topic} with a subscription named ${consumerQueue(service, kebab, kind)} (for the emulator, add both to docker/servicebus-config.json and restart it).`;
}

/**
 * Renders the topic and queue constants.
 *
 * @param names - The handler's naming forms
 * @param options - Names the service and the runtime
 * @param kind - Which handler reads them
 * @returns The two declarations
 */
export function messagingAddress(
  names: DerivedNames,
  options: SchematicOptions,
  kind: MessagingKind,
): string {
  const work = kind === 'subscription' ? 'message' : 'request';
  // A Cloudflare queue has one consumer Worker, so "each service" is not true there.
  const others =
    options.runtime === 'cloudflare-workers' || kind === 'responder'
      ? ''
      : 'Another service that names its own queue receives every message too.';
  return `/** Topic this ${kind} reads. */
export const ${names.screaming}_TOPIC = '${messagingTopic(names.kebab)}';

${
  others === ''
    ? `/** Queue the replicas of this service share, so one of them handles each ${work}. */`
    : `/**
 * Queue the replicas of this service share, so one of them handles each ${work}.
 * ${others}
 */`
}
export const ${names.screaming}_QUEUE = '${consumerQueue(options.service ?? 'app', names.kebab, kind)}';`;
}

/**
 * Renders the shared messaging barrel with this handler in it.
 *
 * @param options - Carries the artifacts already on disk
 * @param kind - The family the new handler belongs to
 * @param names - The new handler's naming forms
 * @returns The managed barrel, which only a file with the CLI's marker line gives way to
 */
export function messagingBarrel(
  options: SchematicOptions,
  kind: MessagingKind,
  names: DerivedNames,
): GeneratedFile {
  return {
    path: MESSAGING_BARREL,
    contents: SUBSCRIPTION_SEAM.renderBarrel({
      ...options.artifacts,
      [kind]: seamNames(options.artifacts, kind, names.kebab),
    }),
    managed: true,
    ownedMarker: MESSAGING_BARREL_MARKER,
  };
}

/**
 * Renders the ingress barrel with a class-based handler in it.
 *
 * @param options - Carries the artifacts already on disk
 * @param ingress - The new class's naming forms
 * @returns The managed barrel
 */
export function ingressBarrel(options: SchematicOptions, ingress: DerivedNames): GeneratedFile {
  return {
    path: INGRESS_SEAM.barrel,
    contents: INGRESS_SEAM.renderBarrel({
      ingress: seamNames(options.artifacts, 'ingress', ingress.kebab),
    }),
    managed: true,
  };
}
