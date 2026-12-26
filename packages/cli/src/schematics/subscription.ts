/**
 * Subscription schematic — a handler for every message published to a topic.
 *
 * Functional projects get a function the `src/messaging/` barrel registers; a
 * class-based project gets a decorated ingress class, through the ingress barrel only.
 *
 * @module
 */
import { INGRESS_SEAM, ingressNames } from '../seams/ingress.ts';
import { SUBSCRIPTION_SEAM } from '../seams/messaging.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';
import { ingressBarrel, messagingAddress, messagingBarrel } from './messaging-files.ts';

/**
 * Generates a subscription.
 *
 * @param names - Naming forms derived from the user's input
 * @param options - Selects the functional or class-based shape and names the service
 * @returns The handler and the barrel that registers it
 */
export function generateSubscription(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  const constants = messagingAddress(names, options, 'subscription');
  const payload = `/** Payload published to the topic. */
export interface ${names.pascal}Message {
  readonly id: string;
}`;
  if (generatorMode(options.plugins) === 'class-based') {
    const ingress = ingressNames(names, 'subscription');
    return [
      {
        path: `${INGRESS_SEAM.dir}/${ingress.kebab}${INGRESS_SEAM.suffix}`,
        contents: `import { Subscribe } from '@setu-ts/decorator-plugin';

${constants}

${payload}

/** Decorated subscription, registered through the ingress barrel. */
export class ${ingress.pascal}Ingress {
  @Subscribe(${names.screaming}_TOPIC, { queue: ${names.screaming}_QUEUE })
  async handle(message: ${names.pascal}Message): Promise<void> {
    // Replace with the subscription's real work.
    await Promise.resolve(message.id);
  }
}
`,
      },
      ingressBarrel(options, ingress),
    ];
  }
  return [
    {
      path: `${SUBSCRIPTION_SEAM.dir}/${names.kebab}${SUBSCRIPTION_SEAM.suffix}`,
      contents: `import type { IMessageBroker, IServiceRegistry, ISubscription } from '@setu-ts/common';

${constants}

${payload}

/** Subscribes at onInit, after every plugin has registered its services. */
export function register${names.pascal}Subscription(
  broker: IMessageBroker,
  services: IServiceRegistry,
): Promise<ISubscription> {
  // Resolve dependencies from services here, before the first message arrives.
  void services;
  return broker.subscribe<${names.pascal}Message>(
    ${names.screaming}_TOPIC,
    async (message) => {
      // Replace with the subscription's real work.
      await Promise.resolve(message.id);
    },
    { queue: ${names.screaming}_QUEUE },
  );
}
`,
    },
    messagingBarrel(options, 'subscription', names),
  ];
}
