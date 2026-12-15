import { describe, expect, it } from 'vitest';
import { generateWsRoute } from '../../../src/schematics/ws-route.ts';
import { deriveNames } from '../../../src/utils/names.ts';
import { options } from './_shared.ts';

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
    // The decorated gateway has no room code, so it carries the note nowhere.
    const decorated = generateWsRoute(deriveNames('board'), {
      ...options(['websocket-plugin', 'decorator-plugin']),
      runtime: 'cloudflare-workers',
    })[0]!.contents;
    expect(decorated).not.toContain('WebSocketRoomsUnavailableError');
  });
});
