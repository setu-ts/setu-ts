import { describe, expect, it } from 'vitest';
import { generateWsRoute } from '../../../src/schematics/ws-route.ts';
import { deriveNames } from '../../../src/utils/names.ts';
import { options, typeCheckVirtual } from './_shared.ts';

/**
 * The text of the method a decorator marks, from the decorator to the method's
 * closing brace at two-space indent; throws when the decorator is absent, so a
 * missing decorator fails rather than comparing against `-1`.
 */
function methodBody(source: string, decorator: string): string {
  const start = source.indexOf(`  ${decorator}\n`);
  if (start === -1) throw new Error(`${decorator} is not in the generated gateway`);
  const end = source.indexOf('\n  }\n', start);
  return source.slice(start, end === -1 ? undefined : end);
}

describe('ws-route schematic', () => {
  it('shows guards in the class decorator and functional third argument', () => {
    const names = deriveNames('board');
    const functional = generateWsRoute(names, options(['websocket-plugin']))[0]!.contents;
    const decorated = generateWsRoute(names, options(['websocket-plugin', 'decorator-plugin']))[0]!
      .contents;
    expect(functional).toContain("// websocket.route('/ws/board', handlers, { guards: [...] });");
    expect(decorated).toContain(
      "// Authorize the handshake: @Gateway('/ws/board', { guards: [...] })",
    );
  });
  it('emits a websocket-plugin-gated route plugin and its managed barrel', () => {
    const files = generateWsRoute(deriveNames('board'), options(['websocket-plugin']));
    expect(files.map((file) => file.path)).toEqual([
      'src/plugins/board.plugin.ts',
      'src/plugins/index.ts',
    ]);
    expect(files[0]?.contents).toContain("websocket.route('/ws/board'");
    expect(files[0]?.contents).toContain("dependencies: ['websocket-plugin']");
    expect(files[1]?.managed).toBe(true);
  });

  it('writes the Workers rooms note above the room code on cloudflare-workers', () => {
    const contents = generateWsRoute(deriveNames('board'), {
      ...options(['websocket-plugin']),
      runtime: 'cloudflare-workers',
    })[0]!.contents;
    expect(contents).toContain('// On Workers, a room needs the realtime backplane: register');
    expect(contents).toContain(
      "// CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '<topic>' } })",
    );
    expect(contents).toContain('// and export RealtimeBackplaneObject; without it');
    expect(contents).toContain('WebSocketRoomsUnavailableError');
    // The note sits above the room code it qualifies.
    expect(contents.indexOf('On Workers, a room needs the realtime backplane')).toBeLessThan(
      contents.indexOf('websocket.room('),
    );
  });

  it('writes no Workers rooms note on another runtime', () => {
    for (const runtime of ['node', 'deno', 'bun'] as const) {
      const contents = generateWsRoute(deriveNames('board'), {
        ...options(['websocket-plugin']),
        runtime,
      })[0]!.contents;
      expect(contents).not.toContain('realtime backplane');
      expect(contents).not.toContain('WebSocketRoomsUnavailableError');
    }
  });

  it('writes the Workers rooms note above the room join in the class gateway too', () => {
    // The decorated gateway is now a working room like the functional plugin, so
    // it carries the same Workers note above its room code.
    const decorated = generateWsRoute(deriveNames('board'), {
      ...options(['websocket-plugin', 'decorator-plugin']),
      runtime: 'cloudflare-workers',
    })[0]!.contents;
    expect(decorated).toContain('WebSocketRoomsUnavailableError');
    expect(decorated.indexOf('On Workers, a room needs the realtime backplane')).toBeLessThan(
      decorated.indexOf('this.websocket.room('),
    );
    // The note is indented to the method body, not the functional callback's.
    expect(decorated).toContain('    // On Workers, a room needs the realtime backplane: register');
  });
});

describe('class-based ws-route gateway', () => {
  const names = deriveNames('chat');
  const decorated = generateWsRoute(names, options(['websocket-plugin', 'decorator-plugin']))[0]!;

  it('emits an ingress class, not a plugin', () => {
    expect(decorated.path).toBe('src/ingress/chat-ws-route.ingress.ts');
  });

  it('takes IWebSocketService through a class-level @Inject(CAPABILITIES.WEBSOCKET)', () => {
    // V13-160 (D2): the gateway resolves the websocket capability the way the
    // functional template does, so the decorated route is a real room.
    expect(decorated.contents).toContain("import { CAPABILITIES } from '@setu-ts/common';");
    expect(decorated.contents).toContain('@Inject(CAPABILITIES.WEBSOCKET)');
    expect(decorated.contents).toContain(
      'constructor(private readonly websocket: IWebSocketService) {}',
    );
  });

  it('joins the room in @OnOpen, storing the room name the functional route stores', () => {
    expect(decorated.contents).toContain("const room = context.query['room'] ?? 'chat';");
    expect(decorated.contents).toContain("connection.data.set('room', room);");
    expect(decorated.contents).toContain('this.websocket.room(room).add(connection);');
    const open = methodBody(decorated.contents, '@OnOpen');
    expect(open).toContain('this.websocket.room(room).add(connection);');
    expect(methodBody(decorated.contents, '@OnMessage')).not.toContain('.add(connection)');
  });

  it('broadcasts to the room except the sender in @OnMessage', () => {
    expect(decorated.contents).toContain(
      'this.websocket.room(room).broadcast(data, { except: connection });',
    );
    expect(methodBody(decorated.contents, '@OnMessage')).toContain(
      'this.websocket.room(room).broadcast(data, { except: connection });',
    );
    expect(methodBody(decorated.contents, '@OnOpen')).not.toContain('.broadcast(');
  });

  it('type-checks the generated gateway under strict + exactOptionalPropertyTypes', () => {
    // The decorator-plugin and websocket-plugin surfaces the file imports are
    // resolved from the workspace, as a scaffolded project resolves them.
    const virtual = new Map<string, string>([
      ['/app/src/ingress/chat-ws-route.ingress.ts', decorated.contents],
    ]);
    expect(typeCheckVirtual(virtual)).toEqual([]);
  });
});
