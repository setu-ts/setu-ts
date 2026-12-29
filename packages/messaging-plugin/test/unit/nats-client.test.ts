import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import { inspect } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { fakeNatsCore } from '../fixtures/mock-nats-jetstream.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

afterEach(() => {
  vi.doUnmock('@nats-io/jetstream');
  vi.doUnmock('@nats-io/transport-node');
});

it('loads JetStream before opening a transport connection', async () => {
  const connect = vi.fn();
  const cause = new Error('Package unavailable');
  vi.doMock('@nats-io/transport-node', () => ({ connect }));
  vi.doMock('@nats-io/jetstream', () => {
    throw cause;
  });
  const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer());
  const error = await broker.connect().catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(OptionalDependencyUnavailableError);
  // Vitest wraps what a mock factory throws.
  expect(error).toMatchObject({ dependency: '@nats-io/jetstream', cause: { cause } });
  expect(String(error)).toContain('@setu-ts/messaging-plugin');
  expect(connect).not.toHaveBeenCalled();
});

it.each([
  Object.assign(new TypeError('Invalid URL'), { input: 'http://user:made-up@bad host' }),
  new TypeError("Invalid URL: 'http://user:made-up@bad host'"),
  Object.assign(new TypeError('user:made-up@bad host'), { code: 'ERR_INVALID_URL' }),
])('names an unreadable url without repeating it (%#)', async (thrown) => {
  vi.doMock('@nats-io/transport-node', () => ({ connect: () => Promise.reject(thrown) }));
  const url = 'nats://user:made-up@bad host';
  const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { url });
  const error = await broker.connect().catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(TypeError);
  expect(String(error)).toContain('NatsBroker: url is not a valid server address');
  expect(inspect(error, { depth: 9, showHidden: true })).not.toContain('made-up');
});

it('keeps any other error of the client', async () => {
  const thrown = new TypeError('something else');
  vi.doMock('@nats-io/transport-node', () => ({ connect: () => Promise.reject(thrown) }));
  const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer());
  await expect(broker.connect()).rejects.toBe(thrown);
});

it('refuses an injected connection that is closed', async () => {
  const jetstreamManager = vi.fn(() => Promise.reject(new Error('closed connection')));
  vi.doMock('@nats-io/jetstream', () => ({ jetstream: vi.fn(), jetstreamManager }));
  const client = { ...fakeNatsCore, close: vi.fn(), isClosed: () => true };
  const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { client });
  await expect(broker.connect()).rejects.toThrow('client is a closed connection');
  expect(jetstreamManager).not.toHaveBeenCalled();
});

it('loads only JetStream for an injected connection', async () => {
  const loadTransport = vi.fn(() => {
    throw new Error('Package unavailable');
  });
  vi.doMock('@nats-io/transport-node', loadTransport);
  const client = {
    options: {},
    request: vi.fn(() => Promise.resolve({})),
    publish: vi.fn(),
    subscribe: vi.fn(),
    close: vi.fn(),
  };
  const jetstreamManager = vi.fn(() =>
    Promise.resolve({ streams: { info: () => Promise.resolve({}) } }),
  );
  const jetstream = vi.fn(() => ({}));
  vi.doMock('@nats-io/jetstream', () => ({ jetstream, jetstreamManager }));
  const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { client });
  await broker.connect();
  expect(jetstreamManager).toHaveBeenCalledWith(client);
  expect(jetstream).toHaveBeenCalledWith(client);
  expect(loadTransport).not.toHaveBeenCalled();
  await broker.disconnect();
});
