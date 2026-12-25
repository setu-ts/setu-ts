/**
 * Responder schematic — a handler that answers `broker.request(...)` on a topic.
 *
 * Functional projects get a function the `src/messaging/` barrel registers; a
 * class-based project gets a decorated ingress class, through the ingress barrel only.
 *
 * @module
 */
import { INGRESS_SEAM, ingressNames } from '../seams/ingress.ts';
import { RESPONDER_SEAM } from '../seams/messaging.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';
import { ingressBarrel, messagingAddress, messagingBarrel } from './messaging-files.ts';

/**
 * Generates a responder.
 *
 * @param names - Naming forms derived from the user's input
 * @param options - Selects the functional or class-based shape and names the service
 * @returns The handler and the barrel that registers it
 */
export function generateResponder(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  const constants = messagingAddress(names, options, 'responder');
  const shapes = `/** Payload the caller sends. */
export interface ${names.pascal}Request {
  readonly id: string;
}

/** Payload the caller receives. */
export interface ${names.pascal}Reply {
  readonly id: string;
}`;
  if (generatorMode(options.plugins) === 'class-based') {
    const ingress = ingressNames(names, 'responder');
    return [
      {
        path: `${INGRESS_SEAM.dir}/${ingress.kebab}${INGRESS_SEAM.suffix}`,
        contents: `import { Respond } from '@setu-ts/decorator-plugin';

${constants}

${shapes}

/** Decorated responder, registered through the ingress barrel. */
export class ${ingress.pascal}Ingress {
  @Respond(${names.screaming}_TOPIC, { queue: ${names.screaming}_QUEUE })
  async handle(request: ${names.pascal}Request): Promise<${names.pascal}Reply> {
    // Replace with the responder's real work.
    return await Promise.resolve({ id: request.id });
  }
}
`,
      },
      ingressBarrel(options, ingress),
    ];
  }
  return [
    {
      path: `${RESPONDER_SEAM.dir}/${names.kebab}${RESPONDER_SEAM.suffix}`,
      contents: `import type { IMessageBroker, IServiceRegistry, ISubscription } from '@setu-ts/common';

${constants}

${shapes}

/** Starts answering at onInit, after every plugin has registered its services. */
export function register${names.pascal}Responder(
  broker: IMessageBroker,
  services: IServiceRegistry,
): Promise<ISubscription> {
  // Resolve dependencies from services here, before the first request arrives.
  void services;
  return broker.respond<${names.pascal}Request, ${names.pascal}Reply>(
    ${names.screaming}_TOPIC,
    async (request) => {
      // Replace with the responder's real work.
      return await Promise.resolve({ id: request.id });
    },
    { queue: ${names.screaming}_QUEUE },
  );
}
`,
    },
    messagingBarrel(options, 'responder', names),
  ];
}
