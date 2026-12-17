/**
 * Register-time refusal labels name the route the way the configured
 * versioning strategy serves it, as `listRoutes` does: `/v1/users` under
 * `'uri'`, and `/users` under `'header'` and `'media-type'`, never `/v1/users`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { VersioningStrategy } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { Component } from '@setu-ts/common';

import { Controller, DecoratorPlugin, Get, Render, Version } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

interface Props {
  readonly users: readonly string[];
}

const UserList = ((props: Props) =>
  `<ul>${props.users.join('')}</ul>`) as unknown as Component<Props>;

/** `@Version('v1')`, applied under every strategy so each label is tested with a version. */
function versionV1(): (value: unknown, context: unknown) => void {
  const inner = Version('v1');
  return (value, context) => inner(value, context as ClassDecoratorContext);
}

/**
 * Registers a versioned `@Render` controller with no view plugin and returns
 * the start refusal, which carries the route label.
 */
async function renderRefusal(strategy: VersioningStrategy): Promise<string> {
  metadataStore.clear();
  @Controller('/users')
  @versionV1()
  class Versioned {
    @Render(UserList)
    @Get('/')
    list(): Props {
      return { users: ['ada'] };
    }
  }
  const app = createApplication({
    versioning: strategy,
    plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Versioned] })],
  });
  const error = await app.start().then(
    () => null,
    (e: unknown) => e,
  );
  metadataStore.clear();
  return error instanceof Error ? error.message : String(error);
}

describe('register-time refusal labels name the served path', () => {
  it('reads the strategy from the plugin context router', () => {
    const { ctx } = createFakeContext();
    expect(ctx.router.prefixesVersionsInPaths()).toBe(true);
  });

  it('uri: the label carries the version (/v1/users)', async () => {
    const message = await renderRefusal({ strategy: 'uri' });
    expect(message).toMatch(/Route GET \/v1\/users/);
    expect(message).not.toMatch(/Route GET \/users\b/);
  });

  it('header: the label carries no version (/users)', async () => {
    const message = await renderRefusal({ strategy: 'header', header: 'X-API-Version' });
    expect(message).toMatch(/Route GET \/users\b/);
    expect(message).not.toMatch(/Route GET \/v1\/users/);
  });

  it('media-type: the label carries no version (/users)', async () => {
    const message = await renderRefusal({ strategy: 'media-type', parameter: 'version' });
    expect(message).toMatch(/Route GET \/users\b/);
    expect(message).not.toMatch(/Route GET \/v1\/users/);
  });
});
