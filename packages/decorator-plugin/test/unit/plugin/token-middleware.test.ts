/**
 * The D14 token-middleware seam: slot creation and the per-application
 * resolution `DecoratorPlugin` runs at `onInit`. Tested through the internal
 * modules by relative path — neither is published surface.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  ContainerToken,
  HandlerResult,
  IContainer,
  IPluginContext,
  IRequestContext,
  IServiceRegistry,
  MiddlewareFunction,
  NextFunction,
} from '@setu-ts/common';
import {
  createCapabilityToken,
  SECURITY_METADATA,
  securityMetadataOf,
  withSecurityMetadata,
} from '@setu-ts/common';

import { createFakeContext } from '../../fixtures/fake-context.ts';
import {
  createMiddlewareSlot,
  resolveMiddlewareSlots,
} from '../../../src/plugin/token-middleware.ts';
import type { TokenMiddlewareSlot } from '../../../src/plugin/token-middleware.ts';

const LABEL = 'Route POST /tools/run (ToolController.run)';
const TOKEN = createCapabilityToken('acme.quota');

/** A registry that records every `has`/`get` call, so resolution counts are observable. */
function countingRegistry(): { readonly registry: IServiceRegistry; readonly calls: string[] } {
  const values = new Map<string, unknown[]>();
  const calls: string[] = [];
  const registry: IServiceRegistry = {
    register<T extends object>(token: string, service: T): void {
      const arr = values.get(token) ?? [];
      arr.push(service);
      values.set(token, arr);
    },
    registerFactory<T extends object>(token: string, factory: () => T): void {
      const arr = values.get(token) ?? [];
      arr.push(factory());
      values.set(token, arr);
    },
    get<T extends object>(token: string): T {
      calls.push(`get:${token}`);
      const arr = values.get(token);
      if (arr === undefined || arr.length === 0) {
        throw new Error(`Service '${token}' not registered`);
      }
      return arr[arr.length - 1] as T;
    },
    getAll<T extends object>(token: string): readonly T[] {
      return (values.get(token) ?? []) as readonly T[];
    },
    has(token: string): boolean {
      calls.push(`has:${token}`);
      const arr = values.get(token);
      return arr !== undefined && arr.length > 0;
    },
    unregister(token: string): boolean {
      return values.delete(token);
    },
  };
  return { registry, calls };
}

/** A DI container whose presence and resolution behave as the test needs. */
function fakeContainer(hasToken: boolean, value?: unknown, error?: unknown): IContainer {
  const container: IContainer = {
    register(): void {},
    has(_token: ContainerToken): boolean {
      return hasToken;
    },
    resolve<T>(_token: ContainerToken<T>): T {
      if (error !== undefined) throw error;
      return value as T;
    },
    forRequest(): IContainer {
      return container;
    },
    dispose(): void {},
    createScope(): IContainer {
      return container;
    },
  };
  return container;
}

/** An error carrying the DI plugin's named-error contract. */
function namedError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

/** One slot for `token`, labelled for the refusals. */
function makeSlot(token: string = TOKEN, label: string = LABEL): TokenMiddlewareSlot {
  return { token, label };
}

describe('createMiddlewareSlot', () => {
  it('passes a function entry through unchanged and files no slot', () => {
    const slots: TokenMiddlewareSlot[] = [];
    const fn: MiddlewareFunction = () => {};
    expect(createMiddlewareSlot(fn, slots, LABEL)).toBe(fn);
    expect(slots).toHaveLength(0);
  });

  it('files a slot for a token entry and leaves it unresolved', () => {
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    expect(slots).toHaveLength(1);
    expect(slots[0].token).toBe(TOKEN);
    expect(slots[0].label).toBe(LABEL);
    expect(slots[0].resolved).toBeUndefined();
    expect(typeof wrapper).toBe('function');
  });

  it('files the wrapper on the slot for the resolution to brand', () => {
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    expect(slots[0].wrapper).toBe(wrapper);
  });

  it('refuses to run before the slot is resolved', () => {
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    // Unreachable in a served request — onInit resolves every slot before the
    // app listens — but a mis-wired build must not call `undefined`.
    expect(() => wrapper({} as never, () => Promise.resolve())).toThrow(
      'never resolved at startup',
    );
  });

  it('delegates to the resolved function with the request arguments', () => {
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    const calls: [unknown, unknown][] = [];
    const resolved: MiddlewareFunction = (ctx, next) => {
      calls.push([ctx, next]);
    };
    slots[0].resolved = resolved;
    const ctx = {} as never;
    const next = (): Promise<void> => Promise.resolve();
    wrapper(ctx, next);
    expect(calls).toEqual([[ctx, next]]);
  });
});

describe('resolveMiddlewareSlots', () => {
  it('fills every slot with the function registered under its token', () => {
    const { ctx } = createFakeContext();
    const fn: MiddlewareFunction = () => {};
    ctx.services.register(TOKEN, fn);
    const slots = [makeSlot(), makeSlot()];
    resolveMiddlewareSlots(ctx, slots);
    expect(slots[0].resolved).toBe(fn);
    expect(slots[1].resolved).toBe(fn);
  });

  it('resolves each distinct token once per application', () => {
    const { ctx: base } = createFakeContext();
    const { registry, calls } = countingRegistry();
    const fn: MiddlewareFunction = () => {};
    registry.register(TOKEN, fn);
    const other = createCapabilityToken('acme.other');
    registry.register(other, fn);
    const ctx: IPluginContext = { ...base, services: registry };
    resolveMiddlewareSlots(ctx, [makeSlot(), makeSlot(), makeSlot(other)]);
    expect(calls.filter((c) => c === `get:${TOKEN}`)).toHaveLength(1);
    expect(calls.filter((c) => c === `get:${other}`)).toHaveLength(1);
  });

  it('refuses an unregistered token with a TypeError naming token, class and method', () => {
    const { ctx } = createFakeContext();
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow(TypeError);
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('acme.quota');
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('ToolController.run');
  });

  it('treats a token the DI container does not have as absent', () => {
    const { ctx } = createFakeContext({ container: fakeContainer(false) });
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow(TypeError);
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('no provider');
  });

  it('refuses a non-function value, naming its kind', () => {
    const cases: [unknown, string][] = [
      [{ not: 'a function' }, 'an object'],
      [null, 'null'],
      [[], 'an array'],
      ['quota', 'a string'],
      [42, 'a number'],
      [undefined, 'undefined'],
    ];
    for (const [value, kind] of cases) {
      const { ctx } = createFakeContext();
      ctx.services.register(TOKEN, value as never);
      expect(() => resolveMiddlewareSlots(ctx, [makeSlot()]), String(kind)).toThrow(TypeError);
      expect(() => resolveMiddlewareSlots(ctx, [makeSlot()]), String(kind)).toThrow(kind);
    }
  });

  it('refuses a request-scoped container provider, keeping the cause', () => {
    const scopeError = namedError('ScopeRequiredError');
    const { ctx } = createFakeContext({ container: fakeContainer(true, undefined, scopeError) });
    try {
      resolveMiddlewareSlots(ctx, [makeSlot()]);
      expect.unreachable('the scoped provider must refuse the start');
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).cause).toBe(scopeError);
      expect((error as Error).message).toContain('requires a request scope');
    }
  });

  it('refuses an unresolvable container provider, keeping the cause', () => {
    const validationError = namedError('ContainerValidationError');
    const { ctx } = createFakeContext({
      container: fakeContainer(true, undefined, validationError),
    });
    try {
      resolveMiddlewareSlots(ctx, [makeSlot()]);
      expect.unreachable('the unresolvable provider must refuse the start');
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).cause).toBe(validationError);
      expect((error as Error).message).toContain('could not be resolved');
    }
  });

  it('propagates an unexpected container error unchanged', () => {
    const boom = new Error('boom');
    const { ctx } = createFakeContext({ container: fakeContainer(true, undefined, boom) });
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('boom');
  });

  it('propagates a non-Error container throw unchanged', () => {
    const { ctx } = createFakeContext({ container: fakeContainer(true, undefined, 'boom') });
    let caught: unknown;
    try {
      resolveMiddlewareSlots(ctx, [makeSlot()]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe('boom');
  });

  it('resolves through the DI container when the registry lacks the token', () => {
    const fn: MiddlewareFunction = () => {};
    const { ctx } = createFakeContext({ container: fakeContainer(true, fn) });
    const slots = [makeSlot()];
    resolveMiddlewareSlots(ctx, slots);
    expect(slots[0].resolved).toBe(fn);
  });

  it('prefers the registry over the container', () => {
    const registryFn: MiddlewareFunction = () => {};
    const containerFn: MiddlewareFunction = () => {};
    const { ctx } = createFakeContext({ container: fakeContainer(true, containerFn) });
    ctx.services.register(TOKEN, registryFn);
    const slots = [makeSlot()];
    resolveMiddlewareSlots(ctx, slots);
    expect(slots[0].resolved).toBe(registryFn);
  });

  it("copies the resolved function's symbol brands onto the wrapper", () => {
    const { ctx } = createFakeContext();
    const branded = withSecurityMetadata(() => {}, { authenticated: true });
    ctx.services.register(TOKEN, branded);
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    resolveMiddlewareSlots(ctx, slots);
    expect(slots[0].resolved).toBe(branded);
    expect(securityMetadataOf(wrapper)?.authenticated).toBe(true);
  });

  it('skips a symbol the source lists but refuses to describe', () => {
    // A lying proxy: `ownKeys` lists the brand, `getOwnPropertyDescriptor`
    // refuses to describe it (allowed — the property is configurable). The
    // copy skips it rather than defining `undefined` on the wrapper.
    const { ctx } = createFakeContext();
    const source = withSecurityMetadata(() => {}, { authenticated: true });
    const lying = new Proxy(source, {
      ownKeys: () => [SECURITY_METADATA],
      getOwnPropertyDescriptor: () => undefined,
    });
    ctx.services.register(TOKEN, lying);
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    resolveMiddlewareSlots(ctx, slots);
    expect(securityMetadataOf(wrapper)).toBeUndefined();
  });

  it('refuses a class registered under a token, naming token, class and method', () => {
    const { ctx } = createFakeContext();
    class Guard {
      handle(): void {}
    }
    ctx.services.register(TOKEN, Guard);
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow(TypeError);
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('acme.quota');
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('ToolController.run');
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow(
      'register a middleware function',
    );
  });

  it('refuses a plain class (no handle method) registered under a token', () => {
    const { ctx } = createFakeContext();
    class Plain {
      run(): void {}
    }
    ctx.services.register(TOKEN, Plain);
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow(TypeError);
    expect(() => resolveMiddlewareSlots(ctx, [makeSlot()])).toThrow('is a class');
  });

  it('accepts or refuses each registered value kind, as one table', () => {
    // One table over the kinds the check sees, each row a value and its
    // expected outcome, driven through resolveMiddlewareSlots. The refusal
    // fires only when the own `prototype` is non-writable AND the source text
    // starts with `class`: a frozen plain function has the former without the
    // latter, and a bound class has neither.
    class PlainClass {}
    class MiddlewareClass {
      handle(): void {}
    }
    const methods = {
      classifyTenant(): void {},
    };
    const rows: [string, unknown, 'accepted' | 'refused'][] = [
      ['plain function', function plain(): void {}, 'accepted'],
      ['arrow', (): void => {}, 'accepted'],
      ['async function', async function asyncFn(): Promise<void> {}, 'accepted'],
      ['method shorthand classifyTenant', methods.classifyTenant, 'accepted'],
      ['frozen function', Object.freeze(function frozen(): void {}), 'accepted'],
      ['async generator', async function* gen(): AsyncGenerator<void> {}, 'accepted'],
      ['class', PlainClass, 'refused'],
      ['IMiddleware class', MiddlewareClass, 'refused'],
      ['bound class', PlainClass.bind(null), 'accepted'],
      ['proxied class', new Proxy(PlainClass, {}), 'accepted'],
      ['Map', Map, 'accepted'],
    ];
    for (const [kind, value, outcome] of rows) {
      const { ctx } = createFakeContext();
      ctx.services.register(TOKEN, value as never);
      const slots: TokenMiddlewareSlot[] = [];
      createMiddlewareSlot(TOKEN, slots, LABEL);
      if (outcome === 'accepted') {
        expect(() => resolveMiddlewareSlots(ctx, slots), kind).not.toThrow();
        expect(slots[0]?.resolved, kind).toBe(value);
      } else {
        expect(() => resolveMiddlewareSlots(ctx, slots), kind).toThrow(TypeError);
        expect(() => resolveMiddlewareSlots(ctx, slots), kind).toThrow('is a class');
      }
    }
  });

  it('accepts a method-shorthand function whose name starts with "class"', () => {
    // The name prints its own source from `toString`; the structural check
    // reads the `prototype` descriptor instead, and a method has none.
    const { ctx } = createFakeContext();
    const methods = {
      classifyTenant(
        _ctx: IRequestContext,
        next: NextFunction,
      ): void | HandlerResult | Promise<void | HandlerResult> {
        return next();
      },
    };
    ctx.services.register(TOKEN, methods.classifyTenant);
    const slots: TokenMiddlewareSlot[] = [];
    const wrapper = createMiddlewareSlot(TOKEN, slots, LABEL);
    resolveMiddlewareSlots(ctx, slots);
    expect(slots[0].resolved).toBe(methods.classifyTenant);
    expect(typeof wrapper).toBe('function');
  });
});
