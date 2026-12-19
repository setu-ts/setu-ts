import { beforeEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import {
  Controller,
  DecoratorPlugin,
  Gateway,
  Get,
  OnOpen,
  OnMessage,
  Roles,
  Permissions,
  Public,
  RequirePolicy,
  ScopedPermissions,
  ScopedRoles,
  UseGuards,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/** A class policy whose only ability a gateway handler might wrongly require. */
class UpdatesPolicy {
  view(): boolean {
    return true;
  }
}

describe('gateway handshake guards', () => {
  beforeEach(() => metadataStore.clear());
  it('refuses before onOpen and connects when the guard accepts', async () => {
    let opened = 0;
    let downstream = 0;
    @Gateway('/ws', {
      guards: [
        (context) => (context.query['allow'] === 'yes' ? true : { status: 403 }),
        () => {
          downstream++;
          return true;
        },
      ],
    })
    class Updates {
      @OnOpen open(): void {
        opened++;
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin({ scalingNotice: false }),
        DecoratorPlugin({ ingress: [Updates] }),
      ],
    });
    await app.start();
    try {
      const websocket = app.services.get(CAPABILITIES.WEBSOCKET);
      const request = (suffix: string) =>
        new Request(`http://localhost/ws${suffix}`, {
          headers: {
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-version': '13',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          },
        });
      expect(await websocket.routeUpgrade!(request(''))).toEqual({ accept: false, status: 403 });
      expect(opened).toBe(0);
      expect(downstream).toBe(0);
      const accepted = await websocket.routeUpgrade!(request('?allow=yes'));
      expect(accepted?.accept).toBe(true);
      if (accepted?.accept) {
        accepted.sink.onOpen({ readyState: 'open', send: () => {}, close: () => {} });
        expect(opened).toBe(1);
        expect(downstream).toBe(1);
        accepted.sink.onClose({ code: 1000, reason: '' });
      }
    } finally {
      await app.stop();
    }
  });

  it.each([
    'roles',
    'permissions',
    'public',
    'policy',
    'scoped-roles',
    'scoped-permissions',
    'class-roles',
    'class-permissions',
    'class-scoped-roles',
  ] as const)('refuses ignored %s decorators at startup', async (kind) => {
    const authorization =
      kind === 'roles'
        ? Roles('admin')
        : kind === 'permissions'
          ? Permissions('write')
          : kind === 'policy'
            ? RequirePolicy(UpdatesPolicy, 'view')
            : kind === 'scoped-roles'
              ? ScopedRoles(['admin'])
              : kind === 'scoped-permissions'
                ? ScopedPermissions(['write'])
                : Public();
    @Gateway('/ws')
    class Updates {
      @OnMessage
      @authorization
      message(): void {}
    }
    @Gateway('/ws-class')
    @Roles('admin')
    class RoleUpdates {
      @OnOpen open(): void {}
    }
    @Gateway('/ws-permissions')
    @Permissions('write')
    class PermissionUpdates {
      @OnOpen open(): void {}
    }
    @Gateway('/ws-scoped')
    @ScopedRoles(['admin'])
    class ScopedUpdates {
      @OnOpen open(): void {}
    }
    const target =
      kind === 'class-roles'
        ? RoleUpdates
        : kind === 'class-permissions'
          ? PermissionUpdates
          : kind === 'class-scoped-roles'
            ? ScopedUpdates
            : Updates;
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [target] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        /@RequirePolicy, @ScopedRoles or @ScopedPermissions on a gateway[\s\S]*@Gateway\(path, \{ guards \}\)/,
      );
    } finally {
      await app.stop();
    }
  });

  it('keeps HTTP authorization on a class whose gateway declares its own guards', async () => {
    @Controller('/mixed')
    @Gateway('/ws-mixed', { guards: [() => ({ status: 401 })] })
    @Roles('admin')
    class Mixed {
      @Get('/report')
      @Permissions('read')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({ controllers: [Mixed], ingress: [Mixed] }),
      ],
    });
    try {
      await app.start();
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level authorization on a mixed class whose gateway has no guards', async () => {
    @Controller('/mixed-open')
    @Gateway('/ws-mixed-open')
    @Roles('admin')
    class MixedOpen {
      @Get('/report')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({ controllers: [MixedOpen], ingress: [MixedOpen] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'MixedOpen uses @Roles, @Permissions, @Public, @RequirePolicy, @ScopedRoles or ' +
          '@ScopedPermissions on a gateway. The class must be listed in `controllers`, have ' +
          'HTTP routes, and declare @Gateway(path, { guards }) for the handshake. MixedOpen ' +
          'declares no @Gateway(path, { guards }).',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @UseGuards on a mixed class whose gateway has no guards', async () => {
    // The class-level `@UseGuards` guards the HTTP routes only: without
    // handshake guards the upgrade stays open while the routes are guarded,
    // the same rule the class-level `@Roles` check above refuses by.
    @Controller('/mixed-pipeline')
    @Gateway('/ws-mixed-pipeline')
    @UseGuards(async (_ctx, next) => await next())
    class MixedPipeline {
      @Get('/report')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({ controllers: [MixedPipeline], ingress: [MixedPipeline] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'MixedPipeline uses @UseGuards with a gateway. A class-level @UseGuards guards HTTP ' +
          'routes only: the class must be listed in `controllers`, have HTTP routes, and declare ' +
          '@Gateway(path, { guards }) for the handshake. MixedPipeline declares no ' +
          '@Gateway(path, { guards }).',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @UseGuards on a listed gateway class with no HTTP routes', async () => {
    @Controller('/route-less-ws')
    @Gateway('/ws-route-less', { guards: [() => ({ status: 401 })] })
    @UseGuards(async (_ctx, next) => await next())
    class RouteLessGateway {
      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({
          controllers: [RouteLessGateway],
          ingress: [RouteLessGateway],
        }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'RouteLessGateway uses @UseGuards with a gateway. A class-level @UseGuards guards HTTP ' +
          'routes only: the class must be listed in `controllers`, have HTTP routes, and declare ' +
          '@Gateway(path, { guards }) for the handshake. RouteLessGateway has no HTTP routes.',
      );
    } finally {
      await app.stop();
    }
  });

  it('keeps class-level @UseGuards on a mixed class whose gateway declares its own guards', async () => {
    @Controller('/mixed-pipeline-kept')
    @Gateway('/ws-mixed-pipeline-kept', { guards: [() => ({ status: 401 })] })
    @UseGuards(async (_ctx, next) => await next())
    class MixedPipelineKept {
      @Get('/report')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({ controllers: [MixedPipelineKept], ingress: [MixedPipelineKept] }),
      ],
    });
    try {
      await app.start();
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @UseGuards on a guarded gateway class listed only in ingress', async () => {
    // Route metadata is not registration: listed only in `ingress`, the class
    // registers no routes, so the class-level declaration enforces nothing —
    // handshake guards do not change that.
    @Controller('/gw-only')
    @Gateway('/ws-gw-only', { guards: [() => ({ status: 401 })] })
    @UseGuards(async (_ctx, next) => await next())
    class GwOnly {
      @Get('/report')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [GwOnly] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'GwOnly uses @UseGuards with a gateway. A class-level @UseGuards guards HTTP routes ' +
          'only: the class must be listed in `controllers`, have HTTP routes, and declare ' +
          '@Gateway(path, { guards }) for the handshake. GwOnly is not listed in `controllers`: ' +
          'list it there so its routes, and with them the declaration, register.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @Roles on a guarded gateway class listed only in ingress', async () => {
    // The same membership rule the class-level `@Roles` check uses: an
    // ingress-only class registers no routes, so its class-level authorization
    // enforces nothing — even with handshake guards declared.
    @Controller('/gw-roles-only')
    @Gateway('/ws-gw-roles-only', { guards: [() => ({ status: 401 })] })
    @Roles('admin')
    class GwRolesOnly {
      @Get('/report')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [GwRolesOnly] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'GwRolesOnly uses @Roles, @Permissions, @Public, @RequirePolicy, @ScopedRoles or ' +
          '@ScopedPermissions on a gateway. The class must be listed in `controllers`, have ' +
          'HTTP routes, and declare @Gateway(path, { guards }) for the handshake. GwRolesOnly ' +
          'is not listed in `controllers`: list it there so its routes, and with them the ' +
          'declaration, register.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses an undecorated subclass of a gateway that declares class-level @Roles', async () => {
    @Gateway('/admin-ws')
    @Roles('admin')
    class AdminGateway {
      @OnOpen open(): void {}
    }
    // The subclass inherits the base's @Gateway and handlers, so it must
    // inherit the refusal too: listing it must not open the upgrade.
    class TenantAdminGateway extends AdminGateway {}
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({ ingress: [TenantAdminGateway] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'TenantAdminGateway (declared on AdminGateway) uses @Roles, @Permissions, @Public, ' +
          '@RequirePolicy, @ScopedRoles or @ScopedPermissions on a gateway. The class must be ' +
          'listed in `controllers`, have HTTP routes, and declare @Gateway(path, { guards }) ' +
          'for the handshake. AdminGateway is not listed in `controllers` and has no HTTP ' +
          'routes; AdminGateway declares no @Gateway(path, { guards }).',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses @Public at class position on a gateway that is also a controller', async () => {
    // TypeScript rejects `@Public()` on a class; a JavaScript caller can still
    // apply it there, and the record it leaves at class position must be
    // examined beside the controller record.
    const atClassLevel = (decorator: unknown): ((target: unknown, context: unknown) => void) =>
      decorator as (target: unknown, context: unknown) => void;
    @atClassLevel(Public())
    @Controller('/dual-ws')
    @Gateway('/ws-dual-public')
    class DualPublic {
      @OnOpen open(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [DualPublic] })],
    });
    try {
      await expect(app.start()).rejects.toThrow('on a gateway');
    } finally {
      await app.stop();
    }
  });

  it('still refuses authorization on the WebSocket handler of a mixed class', async () => {
    @Controller('/mixed-ws')
    @Gateway('/ws-mixed-refused')
    class MixedRefused {
      @Get('/report')
      report(): { readonly ok: boolean } {
        return { ok: true };
      }

      @OnOpen
      @Roles('admin')
      open(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        DecoratorPlugin({ controllers: [MixedRefused], ingress: [MixedRefused] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow('on a gateway');
    } finally {
      await app.stop();
    }
  });
});
