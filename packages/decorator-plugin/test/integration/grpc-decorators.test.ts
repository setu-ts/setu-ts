/**
 * gRPC decorators, through a real kernel application with the real
 * `GrpcPlugin`: a `@GrpcService` class answers unary and server-streaming
 * calls, an undecorated method answers Connect's own `unimplemented`, every
 * start refusal names what is wrong, and the decorator form answers exactly
 * like the function form registered for the same definition.
 *
 * The client calls ride the real connect-node transport (Node only, as the
 * gRPC plugin's own real-transport tests are); the start refusals run
 * anywhere the Connect runtime loads.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type {
  Constructor,
  GrpcClientOptions,
  GrpcServiceDefinition,
  IPlugin,
} from '@setu-ts/common';

import { DecoratorPlugin, GrpcMethod, GrpcService } from '../../src/index.ts';
import {
  Ability,
  Controller,
  Get,
  Permissions,
  Policy,
  Public,
  RequirePolicy,
  Roles,
  ScopedPermissions,
  ScopedRoles,
  UseGuards,
} from '../../src/index.ts';
import type { SetuClassDecorator } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { GrpcPlugin, grpcClient } from '../../../grpc-plugin/src/index.ts';
import { loadConnectModule } from '../../../grpc-plugin/src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../../../grpc-plugin/test/fixtures/echo-descriptors.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

const describeNode = describe.skipIf(typeof Deno !== 'undefined');

/**
 * Applies a method-only decorator at CLASS level, as an untyped caller could:
 * TypeScript rejects the application, and start must refuse it anyway.
 */
function atClassLevel(decorator: unknown): SetuClassDecorator {
  return decorator as SetuClassDecorator;
}

/** A policy class for the `@RequirePolicy` refusals. */
@Policy('grpc-guard')
class GrpcGuardPolicy {
  @Ability()
  read(): boolean {
    return true;
  }
}

/** The real descriptors, revived once through the plugin's own loader. */
async function definitions(): Promise<{
  echo: GrpcServiceDefinition;
  stream: GrpcServiceDefinition;
}> {
  const runtime = await loadConnectModule();
  const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
  return {
    echo: runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition,
    stream: runtime.getService(registry, 'example.StreamService') as GrpcServiceDefinition,
  };
}

type App = ReturnType<typeof createApplication>;

const apps: App[] = [];

/** A client over the real connect-node transport, loosely typed for the assertions. */
function clientOf(
  app: App,
  definition: GrpcServiceDefinition,
  url: string,
  options?: GrpcClientOptions,
): unknown {
  return grpcClient(
    app.services,
    definition as unknown as Parameters<typeof grpcClient>[1],
    url,
    options,
  );
}

/** Starts an app on a fresh port, returning it with its base URL. */
async function start(plugins: readonly IPlugin[]): Promise<{ app: App; url: string }> {
  const app = createApplication({ plugins: [...plugins] });
  const port = await unusedPort();
  await app.start({ port, hostname: '127.0.0.1' });
  apps.push(app);
  return { app, url: `http://127.0.0.1:${port}` };
}

/** Starts the app, returning the rejection error (or undefined when it did not reject). */
async function startError(app: App): Promise<Error | undefined> {
  try {
    await app.start();
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

beforeEach(() => metadataStore.clear());

describeNode('grpc decorators — served calls', () => {
  it('answers a unary call from the decorated method', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: `echo: ${request.message}` };
      }

      // Undecorated: never a handler, whatever its name.
      helper(): string {
        return 'not a procedure';
      }
    }
    const { app, url } = await start([
      RuntimePlugin({ http2: true }),
      GrpcPlugin(),
      DecoratorPlugin({ ingress: [Echo] }),
    ]);
    const client = clientOf(app, echo, url) as {
      echo: (request: { message: string }) => Promise<{ response: string }>;
    };
    await expect(client.echo({ message: 'hi' })).resolves.toMatchObject({
      response: 'echo: hi',
    });
  });

  it('answers a server-streaming call, the async generator passing through', async () => {
    const { stream } = await definitions();
    @GrpcService(stream)
    class Streams {
      @GrpcMethod()
      async *serverStream(request: { prefix: string }): AsyncGenerator<{ message: string }> {
        for (let i = 0; i < 3; i++) yield { message: `${request.prefix}-${i}` };
      }
    }
    const { app, url } = await start([
      RuntimePlugin({ http2: true }),
      GrpcPlugin(),
      DecoratorPlugin({ ingress: [Streams] }),
    ]);
    const client = clientOf(app, stream, url) as {
      serverStream: (request: { prefix: string }) => AsyncIterable<{ message: string }>;
    };
    const messages: string[] = [];
    for await (const message of client.serverStream({ prefix: 'p' })) {
      messages.push(message.message);
    }
    expect(messages).toEqual(['p-0', 'p-1', 'p-2']);
  });

  /**
   * Posts one Connect unary call on the wire, without a Connect client: the
   * answer is the app's own HTTP response.
   */
  async function callUnary(
    url: string,
    procedure: string,
    body: Record<string, unknown> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`${url}/${procedure}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it('answers an undecorated definition method with unimplemented', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }

      // `ping` IS a procedure of the definition, but carries no @GrpcMethod.
      ping(): { pong: string } {
        return { pong: 'never served' };
      }
    }
    const { app, url } = await start([
      RuntimePlugin(),
      GrpcPlugin(),
      DecoratorPlugin({ ingress: [Echo] }),
    ]);
    const client = clientOf(app, echo, url, { httpVersion: '1.1' }) as {
      echo: (request: { message: string }) => Promise<{ response: string }>;
    };
    // The decorated one answers; the undecorated one is Connect's own
    // `unimplemented` on the wire, not a handler of ours. The wire path
    // carries the proto method name, not the camelCase local one.
    await expect(client.echo({ message: 'x' })).resolves.toMatchObject({ response: 'x' });
    const { body } = await callUnary(url, 'example.EchoService/Ping');
    expect(body['code']).toBe('unimplemented');
  });

  it('answers identically to the function form registered for the same definition', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: `d: ${request.message}` };
      }
    }
    const { app: decorated, url: decoratedUrl } = await start([
      RuntimePlugin(),
      GrpcPlugin(),
      DecoratorPlugin({ ingress: [Echo] }),
    ]);
    const { app: functional, url: functionalUrl } = await start([
      RuntimePlugin(),
      GrpcPlugin({
        services: [
          {
            definition: echo,
            implementation: {
              echo: (request: { message: string }) => ({ response: `d: ${request.message}` }),
            },
          },
        ],
      }),
    ]);
    interface EchoClient {
      echo: (request: { message: string }) => Promise<{ response: string }>;
    }
    const fromDecorated = clientOf(decorated, echo, decoratedUrl, {
      httpVersion: '1.1',
    }) as EchoClient;
    const fromFunctional = clientOf(functional, echo, functionalUrl, {
      httpVersion: '1.1',
    }) as EchoClient;
    await expect(fromDecorated.echo({ message: 'q' })).resolves.toMatchObject({
      response: 'd: q',
    });
    await expect(fromFunctional.echo({ message: 'q' })).resolves.toMatchObject({
      response: 'd: q',
    });
    // Both forms leave `ping` to Connect's default the same way.
    await expect(callUnary(decoratedUrl, 'example.EchoService/Ping')).resolves.toMatchObject({
      body: { code: 'unimplemented' },
    });
    await expect(callUnary(functionalUrl, 'example.EchoService/Ping')).resolves.toMatchObject({
      body: { code: 'unimplemented' },
    });
  });
});

describe('grpc decorators — start refusals', () => {
  it('refuses a @GrpcMethod naming a procedure the definition lacks', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod('shout')
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [Echo] })],
    });
    try {
      const error = await startError(app);
      expect(error?.message).toBe(
        "Echo.echo declares @GrpcMethod('shout'), but example.EchoService has no such " +
          'procedure. Procedures of example.EchoService: echo, ping.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses two @GrpcMethod handlers mapping to one local name', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod('echo')
      first(request: { message: string }): { response: string } {
        return { response: request.message };
      }

      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [Echo] })],
    });
    try {
      const error = await startError(app);
      expect(error?.message).toBe(
        'Echo maps two @GrpcMethod handlers (first, echo) to one local name ' +
          "'echo' of example.EchoService. Declare one handler per procedure.",
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses a @GrpcMethod on a class with no @GrpcService', async () => {
    await definitions();
    class Orphan {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [Orphan] })],
    });
    try {
      const error = await startError(app);
      expect(error?.message).toBe(
        'Orphan has @GrpcMethod handlers but no @GrpcService(definition). ' +
          'Declare @GrpcService(definition) on the class.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses a second @GrpcService on one class', async () => {
    const { echo, stream } = await definitions();
    @GrpcService(echo)
    @GrpcService(stream)
    class Two {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [Two] })],
    });
    try {
      const error = await startError(app);
      expect(error?.message).toBe(
        'Two declares 2 @GrpcService definitions; one class implements one service.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses a decorated class with no CAPABILITIES.GRPC provider', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ ingress: [Echo] })],
    });
    try {
      const error = await startError(app);
      // The provider presence check runs in the pre-pass and names the METHOD
      // that needs the capability (the same rule the @SubscribeBatch check
      // follows), not the decorator.
      expect(error?.message).toBe(
        'Echo.echo is decorated for non-HTTP ingress, but GrpcPlugin is not ' +
          'registered to provide grpc. Register GrpcPlugin (or another provider of grpc).',
      );
    } finally {
      await app.stop();
    }
  });

  // Each of the four HTTP authorization decorators refuses on a @GrpcService
  // class and on a @GrpcMethod, through one refusal path
  // (`refuseGrpcHttpAuth`): they guard HTTP requests and would silently guard
  // nothing here. @Public and @RequirePolicy are method-only decorators, so
  // their class-level applications are untyped — what a JavaScript caller
  // could do, and what start must refuse anyway.
  const CLASS_LEVEL_REFUSALS: ReadonlyArray<{
    readonly decorator: string;
    readonly decorated: (definition: GrpcServiceDefinition) => Constructor;
  }> = [
    {
      decorator: '@Roles',
      decorated: (definition) => {
        @Roles('admin')
        @GrpcService(definition)
        class Echo {
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@Permissions',
      decorated: (definition) => {
        @Permissions('write')
        @GrpcService(definition)
        class Echo {
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@Public',
      decorated: (definition) => {
        @atClassLevel(Public())
        @GrpcService(definition)
        class Echo {
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@RequirePolicy',
      decorated: (definition) => {
        @atClassLevel(RequirePolicy(GrpcGuardPolicy, 'read'))
        @GrpcService(definition)
        class Echo {
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@ScopedRoles',
      decorated: (definition) => {
        @ScopedRoles(['admin'])
        @GrpcService(definition)
        class Echo {
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@ScopedPermissions',
      decorated: (definition) => {
        @ScopedPermissions(['read'])
        @GrpcService(definition)
        class Echo {
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
  ];

  const METHOD_LEVEL_REFUSALS: ReadonlyArray<{
    readonly decorator: string;
    readonly decorated: (definition: GrpcServiceDefinition) => Constructor;
  }> = [
    {
      decorator: '@Roles',
      decorated: (definition) => {
        @GrpcService(definition)
        class Echo {
          @Roles('admin')
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@Permissions',
      decorated: (definition) => {
        @GrpcService(definition)
        class Echo {
          @Permissions('write')
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@Public',
      decorated: (definition) => {
        @GrpcService(definition)
        class Echo {
          @Public()
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@RequirePolicy',
      decorated: (definition) => {
        @GrpcService(definition)
        class Echo {
          @RequirePolicy(GrpcGuardPolicy, 'read')
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@ScopedRoles',
      decorated: (definition) => {
        @GrpcService(definition)
        class Echo {
          @ScopedRoles(['admin'])
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
    {
      decorator: '@ScopedPermissions',
      decorated: (definition) => {
        @GrpcService(definition)
        class Echo {
          @ScopedPermissions(['read'])
          @GrpcMethod()
          echo(request: { message: string }): { response: string } {
            return { response: request.message };
          }
        }
        return Echo;
      },
    },
  ];

  const authRefusalApp = (target: Constructor): ReturnType<typeof createApplication> =>
    createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [target] })],
    });

  const HTTP_AUTH_WAY_OUT =
    'HTTP authorization decorators guard HTTP requests and never reach an RPC; ' +
    'authorize calls in a server interceptor (GrpcPluginOptions.interceptors).';

  it.each(CLASS_LEVEL_REFUSALS)(
    'refuses $decorator on a @GrpcService class',
    async ({ decorator, decorated }) => {
      const { echo } = await definitions();
      const target = decorated(echo);
      const app = authRefusalApp(target);
      try {
        const error = await startError(app);
        expect(error?.message).toBe(
          `Echo uses ${decorator} on a gRPC service. ${HTTP_AUTH_WAY_OUT}`,
        );
      } finally {
        await app.stop();
      }
    },
  );

  it.each(METHOD_LEVEL_REFUSALS)(
    'refuses $decorator on a @GrpcMethod',
    async ({ decorator, decorated }) => {
      const { echo } = await definitions();
      const target = decorated(echo);
      const app = authRefusalApp(target);
      try {
        const error = await startError(app);
        expect(error?.message).toBe(
          `Echo.echo uses ${decorator} on a gRPC method. ${HTTP_AUTH_WAY_OUT}`,
        );
      } finally {
        await app.stop();
      }
    },
  );

  it('refuses a @GrpcMethod naming an inherited key of the definition', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class Echo {
      @GrpcMethod('toString')
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [Echo] })],
    });
    try {
      const error = await startError(app);
      // `Object.hasOwn`, not an index read: `toString` is inherited, not a
      // procedure of the definition, and must be refused like any other name
      // no procedure carries.
      expect(error?.message).toBe(
        "Echo.echo declares @GrpcMethod('toString'), but example.EchoService has no such " +
          'procedure. Procedures of example.EchoService: echo, ping.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses two classes declaring the same service definition', async () => {
    const { echo } = await definitions();
    @GrpcService(echo)
    class First {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: `first: ${request.message}` };
      }
    }
    @GrpcService(echo)
    class Second {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: `second: ${request.message}` };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [First, Second] })],
    });
    try {
      const error = await startError(app);
      expect(error?.message).toBe(
        'First and Second both declare @GrpcService for example.EchoService. ' +
          'One definition is implemented by one class.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses @Public at class position on a dual @Controller + @GrpcService class', async () => {
    const { echo } = await definitions();
    @atClassLevel(Public())
    @Controller('/echo')
    @GrpcService(echo)
    class Dual {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [Dual] })],
    });
    try {
      const error = await startError(app);
      // The class carries a controller record, so the record the untyped
      // `@Public` leaves at CLASS POSITION must still be examined — the
      // refusal may not stop at the first record it finds.
      expect(error?.message).toBe(
        'Dual uses @Public on a gRPC service. HTTP authorization decorators guard ' +
          'HTTP requests and never reach an RPC; authorize calls in a server interceptor ' +
          '(GrpcPluginOptions.interceptors).',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @UseGuards on a dual @Controller + @GrpcService class', async () => {
    // The gRPC half is refused outright, as `refuseGrpcHttpAuth` refuses
    // class-level `@Roles`: HTTP guards never reach an RPC. The class is
    // listed in `controllers` with a registered route, so the exemption for
    // queue/scheduler/event/messaging/CQRS ingress does not reach it either.
    const { echo } = await definitions();
    @Controller('/echo-http')
    @UseGuards(async (_ctx, next) => await next())
    @GrpcService(echo)
    class DualGuards {
      @Get('/')
      read(): { readonly ok: boolean } {
        return { ok: true };
      }

      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: request.message };
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        GrpcPlugin(),
        DecoratorPlugin({ controllers: [DualGuards], ingress: [DualGuards] }),
      ],
    });
    try {
      const error = await startError(app);
      expect(error?.message).toContain('DualGuards uses @UseGuards on a gRPC service');
    } finally {
      await app.stop();
    }
  });

  it('starts two applications declaring one definition with different classes', async () => {
    const { echo } = await definitions();
    // The owner map is scoped to ONE registration pass: two applications in
    // one process, NO store clear between their starts, each with its own
    // class for the same definition, both start. Within one application two
    // classes are still refused (the test above).
    @GrpcService(echo)
    class AppOneEcho {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: `one: ${request.message}` };
      }
    }
    const first = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [AppOneEcho] })],
    });
    await first.start({ port: await unusedPort(), hostname: '127.0.0.1' });
    apps.push(first);

    @GrpcService(echo)
    class AppTwoEcho {
      @GrpcMethod()
      echo(request: { message: string }): { response: string } {
        return { response: `two: ${request.message}` };
      }
    }
    const second = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin(), DecoratorPlugin({ ingress: [AppTwoEcho] })],
    });
    try {
      await expect(
        second.start({ port: await unusedPort(), hostname: '127.0.0.1' }),
      ).resolves.toBeUndefined();
      apps.push(second);
    } finally {
      // afterEach stops everything in `apps`; `second` is pushed only once it
      // started, so a refused start still gets stopped here.
      if (!apps.includes(second)) await second.stop().catch(() => undefined);
    }
  });
});
