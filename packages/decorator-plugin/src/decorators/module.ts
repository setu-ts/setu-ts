/**
 * The `@Module` decorator — groups controllers and providers under one class.
 *
 * A module is a declaration, not a runtime object. `DecoratorPlugin` flattens
 * activated module trees into the controller and provider lists it already
 * registers; nothing constructs the decorated module class.
 *
 * @module
 */
import '../metadata/symbol-metadata.ts';

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { Constructor, ModuleFactoryProvider } from '@setu-ts/common';

import { readClasses } from '../class-list.ts';
import { classDecorator } from '../metadata/context-bridge.ts';
import type { SetuClassDecorator } from '../metadata/context-bridge.ts';

const checks = optionChecks('decorator-plugin');

/** Reads the provider list: each entry is a class, or a factory entry with its own token. */
function readProviders(
  value: readonly (Constructor | ModuleFactoryProvider)[] | undefined,
): readonly (Constructor | ModuleFactoryProvider)[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `decorator-plugin: 'providers' must be a list of classes and factory entries; received ` +
        `${describeValueKind(value)}. For one entry, use [value].`,
    );
  }
  const providers = Array.from(value as readonly (Constructor | ModuleFactoryProvider)[]);
  providers.forEach((provider, index) => {
    if (typeof provider === 'function') return;
    const name = `providers[${index}]`;
    const entry = checks.required.object(name, provider);
    // A token is text, or an object from createToken().
    if (typeof entry.provide === 'object' && entry.provide !== null) {
      checks.required.object(`${name}.provide`, entry.provide);
    } else {
      checks.required.text(`${name}.provide`, entry.provide);
    }
    checks.required.func(`${name}.useFactory`, entry.useFactory);
  });
  return providers;
}

/**
 * What a `@Module` declares.
 *
 * There is no `exports` member: Setu-TS has one application-wide service
 * registry and optional DI container, not a module visibility boundary.
 *
 * @since 0.2.0
 */
export interface ModuleOptions {
  /** Controller classes this module contributes. */
  readonly controllers?: readonly Constructor[];
  /**
   * Providers this module contributes: classes, and — since 0.13.0 — factory
   * entries that name their own token (`{ provide, useFactory, inject?, scope? }`),
   * for a value no class constructs. A factory entry is registered before the
   * classes, so a class can inject it.
   */
  readonly providers?: readonly (Constructor | ModuleFactoryProvider)[];
  /** Other modules that this module includes. */
  readonly imports?: readonly Constructor[];
}

/**
 * Groups controllers and providers under one class.
 *
 * Pass this class, or a root module that imports it, to
 * `DecoratorPlugin({ modules })`.
 *
 * @param options - The controllers, providers, and imported modules
 * @returns A standard class decorator
 * @example
 * ```typescript
 * @Module({ controllers: [UsersController], providers: [UsersService] })
 * export class UsersModule {}
 *
 * @Module({ imports: [UsersModule] })
 * export class AppModule {}
 *
 * app.register(DecoratorPlugin({ modules: [AppModule] }));
 * ```
 * @since 0.2.0
 */
export function Module(options: ModuleOptions): SetuClassDecorator {
  checks.required.object('options', options);
  const controllers = readClasses('controllers', options.controllers) ?? [];
  const providers = readProviders(options.providers);
  const imports = readClasses('imports', options.imports) ?? [];
  return classDecorator((store, target) => {
    store.mergeModule(target, { controllers, providers, imports });
  });
}
