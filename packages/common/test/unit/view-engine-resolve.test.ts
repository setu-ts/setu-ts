/**
 * `resolveViewEngine` — the one lookup `renderView` and `@Render` share.
 *
 * Tiny fakes stand in for the two sources (registry, container) with only
 * the members the helper calls, so the five cases pin the helper's own
 * logic rather than a kernel's registry implementation.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  CapabilityToken,
  ContainerToken,
  IContainer,
  IServiceRegistry,
  IViewEngine,
  Provider,
  ProviderOptions,
} from '../../src/index.ts';
import { CAPABILITIES, resolveViewEngine } from '../../src/index.ts';

const engineOf = (tag: string): IViewEngine => ({ render: () => tag });

/**
 * A registry double. `has` answers only for the two tokens the helper probes;
 * `get` returns the supplied view engine / container, and throws the way a
 * real missing registration would.
 */
function makeRegistry(
  view: IViewEngine | undefined,
  container: IContainer | undefined,
): IServiceRegistry {
  return {
    has: (token: CapabilityToken): boolean => {
      if (token === CAPABILITIES.VIEW) return view !== undefined;
      if (token === CAPABILITIES.DI_CONTAINER) return container !== undefined;
      return false;
    },
    get: <T extends object>(token: CapabilityToken): T => {
      if (token === CAPABILITIES.VIEW) {
        if (view === undefined) {
          throw new Error("No service registered for capability 'view'");
        }
        return view as T;
      }
      if (token === CAPABILITIES.DI_CONTAINER) {
        if (container === undefined) {
          throw new Error("No service registered for capability 'di-container'");
        }
        return container as T;
      }
      throw new Error(`unexpected token ${String(token)}`);
    },
    register: () => {},
    registerFactory: () => {},
    getAll: () => [],
    unregister: () => false,
  } as IServiceRegistry;
}

interface ContainerDouble {
  readonly container: IContainer;
  readonly calls: { has: number; resolve: number };
}

/**
 * A container double standing in for the `CAPABILITIES.DI_CONTAINER` token.
 * `has` answers only for what was supplied; `resolve` counts its calls so a
 * test can prove it never ran.
 */
function makeContainer(options: {
  hasView: boolean;
  engine?: IViewEngine;
  throwsWith?: Error;
}): ContainerDouble {
  const calls = { has: 0, resolve: 0 };
  const container: IContainer = {
    register<T>(
      _token: ContainerToken<T>,
      _provider: Provider<T>,
      _options?: ProviderOptions<T>,
    ): void {},
    resolve<T>(_token: ContainerToken<T>): T {
      calls.resolve += 1;
      if (options.throwsWith !== undefined) {
        throw options.throwsWith;
      }
      return options.engine as T;
    },
    has(_token: ContainerToken): boolean {
      calls.has += 1;
      return options.hasView;
    },
    createScope(): IContainer {
      return container;
    },
    forRequest(): IContainer {
      return container;
    },
    dispose(): void {},
  };
  return { container, calls };
}

describe('resolveViewEngine', () => {
  it('returns the registry VIEW engine and never consults the container', () => {
    const viewEngine = engineOf('REGISTRY-ENGINE');
    const { container, calls } = makeContainer({
      hasView: true,
      engine: engineOf('CONTAINER-ENGINE'),
    });
    const services = makeRegistry(viewEngine, container);

    expect(resolveViewEngine(services)).toBe(viewEngine);
    expect(calls.has).toBe(0);
    expect(calls.resolve).toBe(0);
  });

  it('returns the container engine when only the container provides VIEW', () => {
    const containerEngine = engineOf('CONTAINER-ENGINE');
    const { container, calls } = makeContainer({ hasView: true, engine: containerEngine });
    const services = makeRegistry(undefined, container);

    expect(resolveViewEngine(services)).toBe(containerEngine);
    expect(calls.resolve).toBe(1);
  });

  it('returns undefined when neither source provides VIEW', () => {
    const services = makeRegistry(undefined, undefined);

    expect(resolveViewEngine(services)).toBeUndefined();
  });

  it('returns undefined and never calls resolve when the container lacks VIEW', () => {
    const { container, calls } = makeContainer({
      hasView: false,
      engine: engineOf('CONTAINER-ENGINE'),
    });
    const services = makeRegistry(undefined, container);

    expect(resolveViewEngine(services)).toBeUndefined();
    expect(calls.resolve).toBe(0);
  });

  it('propagates a container resolve failure untouched', () => {
    const { container, calls } = makeContainer({
      hasView: true,
      throwsWith: new Error('boom'),
    });
    const services = makeRegistry(undefined, container);

    expect(() => resolveViewEngine(services)).toThrow('boom');
    expect(calls.resolve).toBe(1);
  });
});
