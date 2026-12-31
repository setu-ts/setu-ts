import { describe, expect, it } from 'vitest';

import { isPlainAddress } from '../../src/workspace/broker-address.ts';
import { createWorkspace } from '../fixtures/workspace-run.ts';

const MANIFEST = '/w/ws/setu.workspace.json';
const MODULE = '/w/ws/apps/mailer/src/transport/index.ts';

describe('the address given with --broker-url', () => {
  it.each([
    ['redis://cache.internal:6379', true],
    ['redis://[::1]:6379/1', true],
    ['nats://a:4222,nats://b:4222', true],
    ['redis://user:example-word@cache.internal:6379', false],
    ['redis://:example-word@cache.internal', false],
    ['redis://cache.internal?password=example-word', false],
    ['redis://cache.internal#example-word', false],
    ['redis://a:6379,redis://user:example-word@b:6379', false],
    ['', false],
  ])('%s is plain: %s', (address, plain) => {
    expect(isPlainAddress(address)).toBe(plain);
  });

  it('is recorded only when it is plain, by both commands that take it', async () => {
    const { fs, run } = await createWorkspace(['--broker', 'redis']);
    const before = fs.read(MANIFEST);
    const address = 'redis://user:example-word@cache.internal:6379';

    const changed = await run(['workspace', 'broker', 'redis', '--broker-url', address]);
    expect(changed.code).toBe(2);
    expect(changed.err).toContain('leave the flag out and set REDIS_URL');
    expect(changed.err).not.toContain('example-word');
    expect(fs.read(MANIFEST)).toBe(before);

    const created = await run(
      ['new', 'other', '--workspace', '--broker', 'redis', '--broker-url', address],
      '/w',
    );
    expect(created.code).toBe(2);
    expect(created.err).toContain('leave the flag out and set REDIS_URL');
    expect(created.err).not.toContain('example-word');
    expect(fs.has('/w/other/setu.workspace.json')).toBe(false);
  });
});

describe('changing one broker setting', () => {
  it('keeps the other one', async () => {
    const { fs, run } = await createWorkspace(['--broker', 'redis']);
    const url = 'redis://cache.internal:6379';
    await run(['generate', 'app', 'mailer', '--template', 'microservice']);
    await run(['workspace', 'broker', 'redis', '--broker-url', url]);
    expect(JSON.parse(fs.read(MANIFEST)).brokerUrl).toBe(url);

    const client = await run(['workspace', 'broker', 'redis', '--redis-client', 'node-redis']);
    expect(client.code).toBe(0);
    expect(client.out).toContain('Updated the redis settings of every member.');
    expect(JSON.parse(fs.read(MANIFEST))).toMatchObject({
      brokerUrl: url,
      redisClient: 'node-redis',
    });
    expect(fs.read(MODULE)).toContain(url);

    await run(['workspace', 'broker', 'redis', '--broker-url', 'redis://other.internal:6379']);
    expect(JSON.parse(fs.read(MANIFEST))).toMatchObject({
      brokerUrl: 'redis://other.internal:6379',
      redisClient: 'node-redis',
    });

    // Naming the default driver puts it back; the address still stays.
    await run(['workspace', 'broker', 'redis', '--redis-client', 'ioredis']);
    const manifest = JSON.parse(fs.read(MANIFEST));
    expect(manifest.redisClient).toBeUndefined();
    expect(manifest.brokerUrl).toBe('redis://other.internal:6379');
  });

  it('drops both when the workspace moves to another broker', async () => {
    const { fs, run } = await createWorkspace([
      '--broker',
      'redis',
      '--redis-client',
      'node-redis',
    ]);
    await run(['workspace', 'broker', 'redis', '--broker-url', 'redis://cache.internal:6379']);
    const moved = await run(['workspace', 'broker', 'nats']);
    expect(moved.out).toContain('Switched every member to the nats broker.');
    const manifest = JSON.parse(fs.read(MANIFEST));
    expect(manifest.brokerUrl).toBeUndefined();
    expect(manifest.redisClient).toBeUndefined();
  });
});

describe('a member named like a service of the local stack', () => {
  it('is refused by generate app, which writes nothing', async () => {
    const { fs, run } = await createWorkspace(['--broker', 'service-bus']);
    for (const name of ['servicebus', 'sqlserver']) {
      const made = await run(['generate', 'app', name, '--template', 'rest']);
      expect(made.code).toBe(1);
      expect(made.err).toContain(`the Compose service "${name}"`);
      expect(fs.has(`/w/ws/apps/${name}/package.json`)).toBe(false);
    }
    // The name belongs to another broker, so it is free here.
    expect((await run(['generate', 'app', 'redis', '--template', 'rest'])).code).toBe(0);
  });

  it('stops a switch to that broker', async () => {
    const { fs, run } = await createWorkspace();
    await run(['generate', 'app', 'nats', '--template', 'rest']);
    const before = fs.read(MANIFEST);
    const moved = await run(['workspace', 'broker', 'nats']);
    expect(moved.code).toBe(1);
    expect(moved.err).toContain('Rename the member first');
    expect(fs.read(MANIFEST)).toBe(before);
  });
});
