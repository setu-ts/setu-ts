/** WebSocket route schematic. */

import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';
import { ingressNames, INGRESS_SEAM } from '../seams/ingress.ts';
import { PLUGINS_SEAM } from '../seams/plugins.ts';
import { seamNames } from '../seams/seam-spec.ts';
import { generatorMode } from '../utils/generator-mode.ts';

/**
 * The rooms note a generated route carries above its room code on a Workers
 * project, indented to the route handler's body; on any other runtime the
 * room code renders without it.
 */
const WORKERS_ROOMS_COMMENT = `          // On Workers, a room needs the realtime backplane: register
          // CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '<topic>' } })
          // and export RealtimeBackplaneObject; without it websocket.room() throws
          // WebSocketRoomsUnavailableError, while single-socket routes keep working
          // (cloudflare-plugin README, Durable Objects — realtime backplane).
`;

/** Generates a plugin that registers one WebSocket route. */
export function generateWsRoute(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  if (generatorMode(options.plugins) === 'class-based') {
    const ingress = ingressNames(names, 'ws-route');
    return [
      {
        path: `${INGRESS_SEAM.dir}/${ingress.kebab}${INGRESS_SEAM.suffix}`,
        contents: `import type { IWebSocketConnection, WebSocketConnectionContext } from '@setu-ts/common';
import { Gateway, OnMessage, OnOpen } from '@setu-ts/decorator-plugin';

/** Decorated WebSocket gateway, registered through the ingress barrel. */
// Authorize the handshake: @Gateway('/ws/${names.kebab}', { guards: [...] })
@Gateway('/ws/${names.kebab}')
export class ${ingress.pascal}Ingress {
  @OnOpen
  open(connection: IWebSocketConnection, context: WebSocketConnectionContext): void {
    connection.data.set('room', context.query['room'] ?? '${names.kebab}');
  }

  @OnMessage
  message(_connection: IWebSocketConnection, _data: string | Uint8Array): void {
    // Replace with the route's real frame handling.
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
  // workerd ties every socket to the request that accepted it, so a room needs
  // the Durable Object backplane there; another runtime renders none of it.
  const roomsNote = options.runtime === 'cloudflare-workers' ? WORKERS_ROOMS_COMMENT : '';
  const contents = `import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext, IWebSocketService } from '@setu-ts/common';

/** Room a connection joins when its URL names none. */
const DEFAULT_ROOM = '${names.kebab}';

/** Registers the ${names.kebab} WebSocket route. */
export function ${names.pascal}Plugin(): IPlugin {
  return {
    name: '${names.kebab}-ws-route',
    version: '0.1.0',
    dependencies: ['websocket-plugin'],
    register(ctx: IPluginContext): void {
      const websocket = ctx.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
      // For handshake authorization, pass guards as the third argument:
      // websocket.route('/ws/${names.kebab}', handlers, { guards: [...] });
      websocket.route('/ws/${names.kebab}', {
        onOpen: (connection, context) => {
          const room = context.query['room'] ?? DEFAULT_ROOM;
          connection.data.set('room', room);
${roomsNote}          websocket.room(room).add(connection);
        },
        onMessage: (connection, data) => {
          const room = connection.data.get('room');
          if (typeof room === 'string') {
            websocket.room(room).broadcast(data, { except: connection });
          }
        },
      });
    },
  };
}
`;
  return [
    { path: `src/plugins/${names.kebab}.plugin.ts`, contents },
    {
      path: PLUGINS_SEAM.barrel,
      contents: PLUGINS_SEAM.renderBarrel({
        plugin: seamNames(options.artifacts, 'plugin', names.kebab),
      }),
      managed: true,
    },
  ];
}
