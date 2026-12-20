import { beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { DecoratorPlugin, Gateway, OnClose, OnMessage, OnOpen } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/** Starts the app, returning the rejection error (or undefined when it did not reject). */
async function startError(app: ReturnType<typeof createApplication>): Promise<Error | undefined> {
  try {
    await app.start();
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

describe('gateway handlers', () => {
  beforeEach(() => metadataStore.clear());

  it('refuses two @OnMessage handlers on one gateway', async () => {
    @Gateway('/ws')
    class Updates {
      @OnMessage first(): void {}
      @OnMessage second(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [Updates] })],
    });
    try {
      const error = await startError(app);
      expect(error).toBeInstanceOf(Error);
      const message = error?.message ?? '';
      expect(message).toContain('@OnMessage');
      expect(message).toContain('first');
      expect(message).toContain('second');
    } finally {
      await app.stop();
    }
  });

  it('refuses duplicate message handlers before constructing the gateway', async () => {
    let constructorRan = false;
    @Gateway('/ws')
    class Updates {
      constructor() {
        constructorRan = true;
      }

      @OnMessage first(): void {}
      @OnMessage second(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [Updates] })],
    });

    try {
      const error = await startError(app);
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toContain('declares 2 @OnMessage handlers');
      expect(constructorRan).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('refuses two @OnOpen handlers on one gateway', async () => {
    @Gateway('/ws')
    class Updates {
      @OnOpen first(): void {}
      @OnOpen second(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [Updates] })],
    });
    try {
      const error = await startError(app);
      expect(error).toBeInstanceOf(Error);
      const message = error?.message ?? '';
      expect(message).toContain('@OnOpen');
      expect(message).toContain('first');
      expect(message).toContain('second');
    } finally {
      await app.stop();
    }
  });

  it('refuses two @OnClose handlers on one gateway', async () => {
    @Gateway('/ws')
    class Updates {
      @OnClose first(): void {}
      @OnClose second(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [Updates] })],
    });
    try {
      const error = await startError(app);
      expect(error).toBeInstanceOf(Error);
      const message = error?.message ?? '';
      expect(message).toContain('@OnClose');
      expect(message).toContain('first');
      expect(message).toContain('second');
    } finally {
      await app.stop();
    }
  });

  it('starts a gateway with one handler per event', async () => {
    @Gateway('/ws')
    class Updates {
      @OnOpen open(): void {}
      @OnMessage message(): void {}
      @OnClose close(): void {}
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [Updates] })],
    });
    try {
      await app.start();
    } finally {
      await app.stop();
    }
  });
});
