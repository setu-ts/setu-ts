import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** Creates a runtime provider with an inert HTTP adapter. */
function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
    },
  };
}

/** Creates one plugin whose lifecycle hooks record their phase and name. */
function lifecyclePlugin(name: string, events: string[]): IPlugin {
  return {
    name,
    version: '1.0.0',
    register(ctx): void {
      ctx.lifecycle.onInit(() => {
        events.push(`init:${name}`);
      });
      ctx.lifecycle.onBootstrap(() => {
        events.push(`bootstrap:${name}`);
      });
      ctx.lifecycle.onStopping(() => {
        events.push(`stopping:${name}`);
      });
      ctx.lifecycle.onShutdown(() => {
        events.push(`shutdown:${name}`);
      });
      ctx.lifecycle.onClose(() => {
        events.push(`close:${name}`);
      });
    },
  };
}

describe('lifecycle hook ordering', () => {
  it('runs each lifecycle phase in its documented registration direction', async () => {
    const events: string[] = [];
    const names = ['first', 'second', 'third'] as const;
    const app = createApplication({
      plugins: [runtimePlugin(), ...names.map((name) => lifecyclePlugin(name, events))],
    });

    await app.start();
    await app.stop();

    const phases = [
      ['init', ['first', 'second', 'third']],
      ['bootstrap', ['first', 'second', 'third']],
      ['stopping', ['third', 'second', 'first']],
      ['shutdown', ['third', 'second', 'first']],
      ['close', ['first', 'second', 'third']],
    ] as const;
    for (const [phase, expected] of phases) {
      expect(
        events
          .filter((event) => event.startsWith(`${phase}:`))
          .map((event) => event.slice(phase.length + 1)),
        phase,
      ).toEqual(expected);
    }
  });
});
