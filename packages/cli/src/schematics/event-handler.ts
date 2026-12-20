/**
 * Domain event handler schematic (gated on `events-plugin`).
 *
 * @module
 */

import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';
import { EVENT_HANDLERS_EXPORT, EVENTS_SEAM } from '../seams/events.ts';
import { ingressNames, INGRESS_SEAM } from '../seams/ingress.ts';
import { seamNames } from '../seams/seam-spec.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import {
  renderConstAssignment,
  renderDeclarationHeader,
  renderMethodSignature,
} from '../utils/render-declaration.ts';
import { fieldInterfaceMembers } from '../utils/fields.ts';

/**
 * Generates an event handler and regenerates the seam barrel that subscribes it.
 *
 * @param names - Naming forms derived from the user's input
 * @param options - Supplies the handlers already present, for the barrel
 * @returns The handler at `src/events/<kebab>.event-handler.ts`, plus the managed
 *   `src/events/index.ts` barrel
 */
export function generateEventHandler(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  const fields = options.fields;
  const payloadMembers =
    fields === undefined ? '  readonly id: string;' : fieldInterfaceMembers(fields);
  const dataRef = fields === undefined ? 'event.data.id' : 'event.data';
  if (generatorMode(options.plugins) === 'class-based') {
    const ingress = ingressNames(names, 'event-handler');
    return [
      {
        path: `${INGRESS_SEAM.dir}/${ingress.kebab}${INGRESS_SEAM.suffix}`,
        contents: `import type { IDomainEvent } from '@setu-ts/common';
import { OnEvent } from '@setu-ts/decorator-plugin';

/** Event type name the bus routes on. */
${renderConstAssignment(`${names.screaming}_EVENT`, `'${names.pascal}'`)}

/** Payload carried by the ${names.kebab} event. */
export interface ${names.pascal}Payload {
${payloadMembers}
}

/**
 * Decorated event subscriber, registered through the ingress barrel.
 * Delivery is in-process and at-most-once: a handler that throws is logged when a
 * logger is registered, otherwise dropped silently, and the event is not
 * redelivered. Cross-service events belong in messaging-plugin's
 * \`defineIntegrationEvent\`.
 */
export class ${ingress.pascal}Ingress {
  @OnEvent(${names.screaming}_EVENT)
  async handle(event: IDomainEvent<${names.pascal}Payload>): Promise<void> {
    await Promise.resolve(${dataRef});
  }
}
`,
      },
      {
        path: INGRESS_SEAM.barrel,
        contents: INGRESS_SEAM.renderBarrel({
          ingress: seamNames(options.artifacts, 'ingress', ingress.kebab),
        }),
        managed: true,
      },
    ];
  }
  const contents = `import type { IDomainEvent } from '@setu-ts/common';
import type { IEventHandler } from '@setu-ts/events-plugin';

/** Event type name the bus routes on. */
${renderConstAssignment(`${names.screaming}_EVENT`, `'${names.pascal}'`)}

/** Payload carried by the ${names.kebab} event. */
export interface ${names.pascal}Payload {
${fields === undefined ? "  /** Replace with the event's real payload. */\n  readonly id: string;" : fieldInterfaceMembers(fields)}
}

/**
 * Handles the ${names.kebab} event.
 *
 * Delivery is in-process and at-most-once: a handler that throws is logged when a
 * logger is registered, otherwise dropped silently, and the event is not
 * redelivered. Cross-service events belong in messaging-plugin's
 * \`defineIntegrationEvent\`.
 *
 * Subscribed through the \`${EVENT_HANDLERS_EXPORT}\` barrel in \`src/events/index.ts\`,
 * which \`setu.config.ts\` passes to \`EventsPlugin\` — so this class needs no further
 * wiring, and any \`bus.publish\` of \`${names.screaming}_EVENT\` reaches it. The plugin
 * subscribes each entry through the exported \`subscribeHandler\`, which is also how to
 * subscribe one by hand. The barrel references the factory below by name, so the
 * factory is the single construction site.
 */
${renderDeclarationHeader(
  `export class ${names.pascal}EventHandler`,
  `implements IEventHandler<${names.pascal}Payload>`,
)}
  /**
   * Reacts to the event.
   *
   * @param event - The published domain event
   */
${renderMethodSignature(
  'async handle',
  [`event: IDomainEvent<${names.pascal}Payload>`],
  'Promise<void>',
)}
    // Replace with the real reaction.
    await Promise.resolve(${dataRef});
  }
}

/**
 * Builds the handler. The barrel references this factory by name, so it is the
 * single construction site — and the place to wire a dependency in.
 * \`EventsPluginOptions.handlers\` accepts a factory that builds a handler from
 * the service registry, called at the \`onInit\` phase, after every plugin has
 * registered, so to take a dependency change the one line to:
 *
 * \`\`\`ts
 * export function create${names.pascal}EventHandler(services: IServiceRegistry): ${names.pascal}EventHandler {
 *   // resolve a capability from services and build with it
 * }
 * \`\`\`
 */
export function create${names.pascal}EventHandler(): ${names.pascal}EventHandler {
  return new ${names.pascal}EventHandler();
}
`;
  return [
    { path: `src/events/${names.kebab}.event-handler.ts`, contents },
    {
      path: EVENTS_SEAM.barrel,
      contents: EVENTS_SEAM.renderBarrel({
        'event-handler': seamNames(options.artifacts, 'event-handler', names.kebab),
      }),
      managed: true,
    },
  ];
}
