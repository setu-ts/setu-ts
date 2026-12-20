import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IViewEngine } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DiPlugin } from '@setu-ts/di-plugin';

import { Controller, DecoratorPlugin, Get, Inject, Injectable, Render } from '../../src/index.ts';

/** An engine whose construction reveals a boot-time resolution. */
@Injectable({ token: CAPABILITIES.VIEW })
class ThrowingEngine implements IViewEngine {
  constructor() {
    throw new Error('view engine was constructed during boot');
  }

  render(): string {
    return '';
  }
}

/** A request-scoped engine, which the root container cannot build. */
@Injectable({ token: CAPABILITIES.VIEW, scope: 'scoped' })
class ScopedEngine implements IViewEngine {
  render(): string {
    return '<p>scoped</p>';
  }
}

/** A dependency a later plugin registers. */
const LATE_DEPENDENCY = 'm143s.late-dependency';

/** An engine whose dependency is registered after DecoratorPlugin. */
@Injectable({ token: CAPABILITIES.VIEW })
@Inject(LATE_DEPENDENCY)
class LateDependencyEngine implements IViewEngine {
  constructor(private readonly dependency: { readonly prefix: string }) {}

  render(): string {
    return `${this.dependency.prefix}<p>late</p>`;
  }
}

/** An engine with a late dependency whose constructor throws. */
@Injectable({ token: CAPABILITIES.VIEW })
@Inject(LATE_DEPENDENCY)
class LateDependencyThrowingEngine implements IViewEngine {
  constructor() {
    throw new Error('late engine cannot be built');
  }

  render(): string {
    return '';
  }
}

/** Registers the late dependency at a priority after DecoratorPlugin's. */
const latePlugin: IPlugin = {
  name: 'late-dependency',
  version: '1.0.0',
  priority: 1000,
  register(ctx): void {
    ctx.services.register(LATE_DEPENDENCY, { prefix: 'LATE:' });
  },
};

/** Simple component for the boot-time rendered route. */
const Page = (): string => '<p>page</p>';

/** Controller with one rendered route. */
@Controller('/render-boot-check')
class RenderController {
  @Render(Page)
  @Get('/')
  page(): Record<string, never> {
    return {};
  }
}

describe('render engine boot check', () => {
  it('does not construct a container engine when there is no @Render route', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), DiPlugin(), DecoratorPlugin({ services: [ThrowingEngine] })],
    });

    await app.start();
    await app.stop();
  });

  it('fails the start with the engine error when a @Render route exists and the engine cannot be built', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        DecoratorPlugin({ services: [ThrowingEngine], controllers: [RenderController] }),
      ],
    });

    await expect(app.start()).rejects.toThrow('view engine was constructed during boot');
  });

  it('fails the start when the only engine is request-scoped and a @Render route exists', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        DecoratorPlugin({ services: [ScopedEngine], controllers: [RenderController] }),
      ],
    });

    const failure = await app.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).constructor.name).toBe('ScopeRequiredError');
  });

  it('starts and renders when the engine depends on a plugin that registers later', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        DecoratorPlugin({ services: [LateDependencyEngine], controllers: [RenderController] }),
        latePlugin,
      ],
    });

    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/render-boot-check' });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('LATE:<p>late</p>');
    } finally {
      await app.stop();
    }
  });

  it('fails the start when an engine with a late dependency cannot be built', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        DecoratorPlugin({
          services: [LateDependencyThrowingEngine],
          controllers: [RenderController],
        }),
        latePlugin,
      ],
    });

    await expect(app.start()).rejects.toThrow('late engine cannot be built');
  });
});
