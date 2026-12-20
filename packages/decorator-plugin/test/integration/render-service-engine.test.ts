/**
 * A view engine supplied as an `@Injectable` service, in both modes.
 *
 * Raised in review on the M92 PR and confirmed by probe: the engine was
 * snapshotted from `ctx.services` BEFORE this plugin's own `registerService`
 * loop, so `@Injectable({ token: CAPABILITIES.VIEW })` — a legitimate way to
 * supply an engine without `ViewPlugin` — failed at `start()` with a message
 * telling the author to register the very plugin they had deliberately
 * replaced. The DI arm failed for a second reason: `registerService` puts an
 * `@Injectable` into `ctx.container` when a container is present, where a
 * registry lookup cannot see it at all.
 *
 * Both arms are pinned because they fail independently.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DiPlugin } from '@setu-ts/di-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { Component, IPlugin, IPluginContext, IViewEngine } from '@setu-ts/common';

import { Controller, DecoratorPlugin, Get, Injectable, Render } from '../../src/index.ts';

@Injectable({ token: CAPABILITIES.VIEW })
class ServiceEngine implements IViewEngine {
  render<P>(component: Component<P>, props: P): string {
    return `ENGINE:${String(component(props))}`;
  }
}

const Page = (props: { readonly title: string }): string => `<p>${props.title}</p>`;

@Controller('/pages')
class PagesController {
  @Render(Page)
  @Get('/one')
  one(): { readonly title: string } {
    return { title: 'hi' };
  }
}

async function serve(plugins: readonly IPlugin[]): Promise<Response> {
  const app = createApplication({
    plugins: [
      ...plugins,
      DecoratorPlugin({ controllers: [PagesController], services: [ServiceEngine] }),
    ],
  });
  await app.start();
  const res = await app.fetch(new Request('http://localhost/pages/one'));
  await app.stop();
  return res;
}

/** The engine the app registers before any request runs. */
const DefaultEngine: IViewEngine = {
  render: (component, props) => `DEFAULT-ENGINE:${String(component(props))}`,
};

function DefaultEnginePlugin(): IPlugin {
  return {
    name: 'default-view-engine',
    version: '0.0.0',
    provides: [CAPABILITIES.VIEW],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.VIEW, DefaultEngine);
    },
  };
}

/** The engine a request opts into when it carries the override header. */
const OverrideEngine: IViewEngine = {
  render: (component, props) => `OVERRIDE-ENGINE:${String(component(props))}`,
};

/**
 * A global middleware that registers the override engine on the request's own
 * `ctx.services` — the same per-request registration the probe uses — when the
 * request carries the override header.
 */
function OverrideMiddlewarePlugin(): IPlugin {
  return {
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
}

describe('a view engine registered as an @Injectable service', () => {
  it('is found through the registry, though it registers after the plugin starts', async () => {
    const res = await serve([RuntimePlugin()]);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await res.text()).toBe('ENGINE:<p>hi</p>');
  });

  it('is found in the DI container, where a registry lookup cannot see it', async () => {
    const res = await serve([RuntimePlugin(), DiPlugin()]);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ENGINE:<p>hi</p>');
  });
});

describe('a per-request override of CAPABILITIES.VIEW', () => {
  it('is used by @Render on the overridden request, and only there', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DefaultEnginePlugin(),
        OverrideMiddlewarePlugin(),
        DecoratorPlugin({ controllers: [PagesController] }),
      ],
    });
    await app.start();

    const plain = await app.fetch(new Request('http://localhost/pages/one'));
    expect(plain.status).toBe(200);
    expect(await plain.text()).toBe('DEFAULT-ENGINE:<p>hi</p>');

    const overridden = await app.fetch(
      new Request('http://localhost/pages/one', { headers: { 'x-override': '1' } }),
    );
    expect(overridden.status).toBe(200);
    expect(await overridden.text()).toBe('OVERRIDE-ENGINE:<p>hi</p>');

    const plainAfterOverride = await app.fetch(new Request('http://localhost/pages/one'));
    expect(plainAfterOverride.status).toBe(200);
    expect(await plainAfterOverride.text()).toBe('DEFAULT-ENGINE:<p>hi</p>');
    await app.stop();
  });
});
