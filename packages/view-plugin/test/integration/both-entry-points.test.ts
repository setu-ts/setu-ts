/**
 * Both entry points, one implementation (M92 §3.10).
 *
 * One real kernel application under the NON-default `engine: 'hono-html'`
 * configuration serves a decorated route (`@Render`) and a functional route
 * (`renderView`) and asserts byte-identical bodies and headers — the test
 * that keeps a helper from hardcoding a default while the service honors
 * configured options.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createTestApp, inject } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';
import { Controller, DecoratorPlugin, Get, Render } from '@setu-ts/decorator-plugin';
import { html } from 'hono/html';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  ContainerToken,
  IContainer,
  IPlugin,
  IPluginContext,
  IRequestContext,
  IViewEngine,
} from '@setu-ts/common';

import { renderView, ViewPlugin } from '../../src/index.ts';

interface PageProps {
  readonly title: string;
}

/** The component BOTH entry points render — authored with the html template. */
const UsersPage = (props: PageProps) => html`<h1>${props.title}</h1>`;

@Controller('/pages')
class PagesController {
  @Render(UsersPage)
  @Get('/decorated')
  decorated(): PageProps {
    return { title: 'Users' };
  }
}

async function createAppUnderTest() {
  const app = await createTestApp({
    plugins: [
      RuntimePlugin(),
      // The NON-default arm: a helper hardcoding 'hono-jsx' would pass every
      // other test and fail this one.
      ViewPlugin({ engine: 'hono-html' }),
      DecoratorPlugin({ controllers: [PagesController] }),
    ],
  });
  app.router.get('/pages/functional', (ctx) => renderView(ctx, UsersPage, { title: 'Users' }));
  return app;
}

/**
 * A DI container holding the engine and nothing else — the registry never
 * sees a `CAPABILITIES.VIEW` provider, so this is the container-only arm.
 */
async function createContainerOnlyApp() {
  const containerEngine: IViewEngine = {
    render: (component, props) => `CONTAINER-ENGINE:${String(component(props))}`,
  };
  const container: IContainer = {
    register: () => {},
    resolve: <T>(_token: ContainerToken<T>): T => containerEngine as T,
    has: (token: ContainerToken): boolean => token === CAPABILITIES.VIEW,
    createScope: () => container,
    forRequest: () => container,
    dispose: () => {},
  };
  const containerOnlyPlugin: IPlugin = {
    name: 'container-only-view-engine',
    version: '0.0.0',
    provides: [CAPABILITIES.DI_CONTAINER],
    register(ctx: IPluginContext): void {
      ctx.services.register<IContainer>(CAPABILITIES.DI_CONTAINER, container);
    },
  };
  const app = await createTestApp({
    plugins: [
      RuntimePlugin(),
      containerOnlyPlugin,
      DecoratorPlugin({ controllers: [PagesController] }),
    ],
  });
  app.router.get('/pages/functional', (ctx) => renderView(ctx, UsersPage, { title: 'Users' }));
  return app;
}

/** The override engine a request opts into when it carries the override header. */
const OverrideEngine: IViewEngine = {
  render: (component, props) => `OVERRIDE-ENGINE:${String(component(props))}`,
};

/**
 * A global middleware that registers the override engine on the request's own
 * `ctx.services` — the same per-request registration the probe uses — when the
 * request carries the override header.
 */
const OverrideEnginePlugin: IPlugin = {
  name: 'view-engine-override-middleware',
  version: '0.0.0',
  register(ctx: IPluginContext): void {
    ctx.middleware.add(async (rc, next) => {
      if (rc.request.headers.get('x-override') === '1') {
        rc.services.register(CAPABILITIES.VIEW, OverrideEngine);
      }
      await next();
    });
  },
};

async function createOverrideApp() {
  const app = await createTestApp({
    plugins: [
      RuntimePlugin(),
      ViewPlugin({ engine: 'hono-html' }),
      OverrideEnginePlugin,
      DecoratorPlugin({ controllers: [PagesController] }),
    ],
  });
  app.router.get('/pages/functional', (ctx) => renderView(ctx, UsersPage, { title: 'Users' }));
  return app;
}

describe('both entry points under a non-default configuration', () => {
  it('renderView refuses by name when no CAPABILITIES.VIEW provider is registered', async () => {
    const ctx = { services: { has: () => false } } as unknown as IRequestContext;

    await expect(renderView(ctx, UsersPage, { title: 'Users' })).rejects.toThrow(
      /CAPABILITIES\.VIEW/,
    );
  });

  it('a decorated route and a functional route answer byte-identically', async () => {
    const app = await createAppUnderTest();

    const decorated = await inject(app, '/pages/decorated');
    const functional = await inject(app, '/pages/functional');

    expect(decorated.statusCode).toBe(200);
    expect(functional.statusCode).toBe(200);
    expect(decorated.body).toBe('<h1>Users</h1>');
    expect(decorated.body).toBe(functional.body);
    expect(decorated.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(decorated.headers.get('content-type')).toBe(functional.headers.get('content-type'));
    await app.stop();
  });
});

describe('container-only engine: both entry points', () => {
  it('renderView and @Render return identical bytes', async () => {
    const app = await createContainerOnlyApp();

    const decorated = await inject(app, '/pages/decorated');
    const functional = await inject(app, '/pages/functional');

    expect(decorated.statusCode).toBe(200);
    expect(functional.statusCode).toBe(200);
    expect(decorated.body).toBe('CONTAINER-ENGINE:<h1>Users</h1>');
    expect(decorated.body).toBe(functional.body);
    expect(decorated.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(decorated.headers.get('content-type')).toBe(functional.headers.get('content-type'));
    await app.stop();
  });
});

describe('per-request override: both entry points', () => {
  it('both return the override engine bytes on the overridden request', async () => {
    const app = await createOverrideApp();

    const headers = { 'x-override': '1' };
    const decorated = await inject(
      app,
      new Request('http://localhost/pages/decorated', { headers }),
    );
    const functional = await inject(
      app,
      new Request('http://localhost/pages/functional', { headers }),
    );

    expect(decorated.statusCode).toBe(200);
    expect(functional.statusCode).toBe(200);
    expect(decorated.body).toBe('OVERRIDE-ENGINE:<h1>Users</h1>');
    expect(functional.body).toBe('OVERRIDE-ENGINE:<h1>Users</h1>');
    expect(decorated.body).toBe(functional.body);

    const decoratedAfterOverride = await inject(app, '/pages/decorated');
    const functionalAfterOverride = await inject(app, '/pages/functional');
    expect(decoratedAfterOverride.statusCode).toBe(200);
    expect(functionalAfterOverride.statusCode).toBe(200);
    expect(decoratedAfterOverride.body).toBe('<h1>Users</h1>');
    expect(functionalAfterOverride.body).toBe('<h1>Users</h1>');
    await app.stop();
  });
});
