import { describe, expect, it } from 'vitest';

import { serviceIdentity } from '../../../src/utils/service-name.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const identity = (dir: string, manifest: string) =>
  serviceIdentity(createFakeFs({ [`${dir}/package.json`]: manifest }), dir, [
    { path: `${dir}/package.json` },
  ]);

describe('the name a service exchanges messages under', () => {
  it.each([
    ['the package’s, without its scope', '{"name":"@shop/orders"}', 'orders'],
    ['the package’s', '{"name":"orders"}', 'orders'],
    ['the folder’s when the package has none', '{}', 'work'],
    ['the folder’s when only a scope is written', '{"name":"@shop/"}', 'work'],
    ['the folder’s when the manifest is no object', '[]', 'work'],
    ['the folder’s when the manifest is null', 'null', 'work'],
    ['the folder’s when the manifest does not parse', '{', 'work'],
  ])('is %s', async (_, manifest, name) => {
    expect((await identity('/work', manifest)).name).toBe(name);
  });

  it('is app for an unnamed package at the filesystem root', async () => {
    expect((await identity('/', '{}')).name).toBe('app');
  });

  it.each([
    ['@google-cloud/pubsub', 'pubsub'],
    ['@azure/service-bus', 'service-bus'],
    ['ioredis', undefined],
  ])('reads a project with %s as on %s', async (client, broker) => {
    const found = await identity('/work', JSON.stringify({ dependencies: { [client]: '^1' } }));
    expect(found.broker).toBe(broker);
  });
});
