import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import { afterEach, expect, it, vi } from 'vitest';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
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

it('loads only JetStream for an injected connection', async () => {
  const loadTransport = vi.fn(() => {
    throw new Error('Package unavailable');
  });
  vi.doMock('@nats-io/transport-node', loadTransport);
  const client = {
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
