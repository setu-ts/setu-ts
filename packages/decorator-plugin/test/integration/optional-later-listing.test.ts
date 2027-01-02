import { beforeEach, describe, expect, it } from 'vitest';
import type {
  Constructor,
  ContainerToken,
  IContainer,
  ILogger,
  LogMetadata,
  Provider,
} from '@setu-ts/common';

import { DecoratorPlugin, Inject, Injectable, Optional } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** A recording logger capturing `warn` calls. */
function recordingLogger(): {
  logger: ILogger;
  warns: { message: string; metadata?: LogMetadata }[];
} {
  const warns: { message: string; metadata?: LogMetadata }[] = [];
  const logger: ILogger = {
    level: 'warn',
    fatal() {},
    error() {},
    info() {},
    debug() {},
    trace() {},
    warn(message, metadata) {
      warns.push(metadata === undefined ? { message } : { message, metadata });
    },
    child() {
      return logger;
    },
  };
  return { logger, warns };
}

function makeClasses(): {
  readonly Late: Constructor<{ readonly kind: string }>;
  readonly Consumer: Constructor<{ readonly dep?: unknown }>;
} {
  @Injectable({ token: 'late' })
  class Late {
    readonly kind = 'late';
  }
  @Injectable()
  @Inject(Optional('late'))
  class Consumer {
    constructor(readonly dep?: unknown) {}
  }
  return { Late, Consumer };
}

describe('optional dependency listed later', () => {
  beforeEach(() => metadataStore.clear());

  it('warns once when the optional service is listed after the class', async () => {
    const { logger, warns } = recordingLogger();
    const { Late, Consumer } = makeClasses();
    const { ctx, services } = createFakeContext({ logger });
    await DecoratorPlugin({ services: [Consumer, Late] }).register(ctx);
    expect(warns).toEqual([
      {
        message: 'Optional dependency is listed later and will be undefined',
        metadata: {
          class: 'Consumer',
          dependency: 'late',
          hint: 'List the service before the class, or register DiPlugin.',
        },
      },
    ]);
    expect(services.get('Consumer')?.[0]).toBeDefined();
    expect((services.get('Consumer')?.[0] as { dep?: unknown } | undefined)?.dep).toBeUndefined();
    expect((services.get('late')?.[0] as { kind: string } | undefined)?.kind).toBe('late');
  });

  it('does not warn when the optional service is listed first', async () => {
    const { logger, warns } = recordingLogger();
    const { Late, Consumer } = makeClasses();
    const { ctx, services } = createFakeContext({ logger });
    await DecoratorPlugin({ services: [Late, Consumer] }).register(ctx);
    expect(warns).toEqual([]);
    expect((services.get('Consumer')?.[0] as { dep?: unknown } | undefined)?.dep).toBe(
      services.get('late')?.[0],
    );
  });

  it('does not warn when the optional token is not listed at all', async () => {
    const { logger, warns } = recordingLogger();
    const { Consumer } = makeClasses();
    const { ctx, services } = createFakeContext({ logger });
    await DecoratorPlugin({ services: [Consumer] }).register(ctx);
    expect(warns).toEqual([]);
    expect(services.get('Consumer')?.[0]).toBeDefined();
    expect((services.get('Consumer')?.[0] as { dep?: unknown } | undefined)?.dep).toBeUndefined();
  });

  it('does not warn on the container path', async () => {
    const { logger, warns } = recordingLogger();
    const { Late, Consumer } = makeClasses();
    const registered: { token: ContainerToken; provider: Provider<unknown> }[] = [];
    const container = {
      register(token: ContainerToken, provider: Provider<unknown>): void {
        registered.push({ token, provider });
      },
      has(token: ContainerToken): boolean {
        return registered.some((entry) => entry.token === token);
      },
      resolve(): never {
        throw new Error('not used');
      },
      createScope(): never {
        throw new Error('not used');
      },
      forRequest(): never {
        throw new Error('not used');
      },
      dispose(): void {},
    };
    const { ctx } = createFakeContext({ logger, container: container as unknown as IContainer });
    await DecoratorPlugin({ services: [Consumer, Late] }).register(ctx);
    expect(warns).toEqual([]);
    expect(registered.map((entry) => entry.token)).toContain('late');
    expect(registered.map((entry) => entry.token)).toContain('Consumer');
  });
});
