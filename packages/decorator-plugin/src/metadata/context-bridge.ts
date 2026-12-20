/**
 * The bridge between TC39 standard decorators and the constructor-keyed
 * {@linkcode MetadataStore}.
 *
 * A standard **member** decorator never receives the class constructor — it is
 * called while the class is still being defined, and `context.addInitializer`
 * runs per instance, long after `DecoratorPlugin.register()` has already read
 * the store. A standard **class** decorator, by contrast, receives both the
 * constructor and the very same `context.metadata` object its members wrote
 * into.
 *
 * So member decorators do not write to the store directly. They defer a closure
 * onto `context.metadata` (see `pending.ts`), which the standard runtime
 * installs on the constructor itself — so the store can drain those closures on
 * its first read of the class, with no cooperation from any class decorator.
 * That is what keeps a class carrying member decorators but no class decorator
 * recorded at all.
 *
 * **One case differs from the legacy form, and it cannot be closed by this
 * design.** Draining needs a constructor, and a carrier holds no reference back
 * to its class, so only a TARGETED read can drain — `getController`,
 * `hasController`, `getService`, `ctorOptional`, `getMethods`, `getRoutesFor`.
 * The target-less reads (`IMetadataStore`'s `controllers`/`services`/`routes`
 * getters and `getCustomDecorators`) therefore do not see a class carrying
 * member decorators and NO class decorator until something has read it by
 * target, where the legacy form recorded it eagerly. Every class the plugin
 * registers carries `@Controller` or `@Injectable`, and a class decorator
 * flushes eagerly below, so the gap is confined to a class no class decorator
 * marks — which the plugin never registers either.
 *
 * The store's write API is unchanged, and `IMetadataStore` (`@setu-ts/common`)
 * stays keyed by `Constructor` exactly as it is committed — this milestone
 * widens no contract in `common`.
 *
 * Not exported from the package barrel: this is the mechanism, not the surface.
 *
 * @module
 */
import type { Constructor } from '@setu-ts/common';

/**
 * The methods-map key a method-only decorator applied at CLASS position stores
 * under, instead of `String(context.name)` — the class's own name, which a
 * route METHOD may also be named (`class Chat` with a `@Get() Chat()` method
 * would collide, and its method record would be misread as the class-position
 * record). The key is RESERVED, not unreachable: a quoted member name can
 * carry a NUL character (`'\0class-position'() {}` is legal), so a class
 * declaring a member with exactly this name collides with it — that class is
 * not supported. Internal only — never re-exported from `src/index.ts`;
 * readers are `methodDecorator`'s write and `classLevelRecords`'s read of the
 * class-position record.
 */
export const CLASS_POSITION_KEY = '\u0000class-position';

import { metadataStore } from './metadata-store.ts';
import { requireDecoratorMetadata } from './symbol-metadata.ts';
import type { MetadataStore } from './metadata-store.ts';
import { defer, takePendingFrom } from './pending.ts';

/**
 * A standard class decorator that records metadata and leaves the class as it
 * is. Returning nothing means the class is never replaced, which is what keeps
 * a decorated class identical to its undecorated self at runtime.
 *
 * @since 0.2.0
 */
export type SetuClassDecorator = (value: unknown, context: ClassDecoratorContext) => void;

/**
 * A standard method decorator that records metadata and leaves the method as it
 * is.
 *
 * @since 0.2.0
 */
export type SetuMethodDecorator = (value: unknown, context: ClassMethodDecoratorContext) => void;

/**
 * A standard decorator valid in either the class or the method position,
 * discriminating on `context.kind`.
 *
 * @since 0.2.0
 */
export type SetuClassOrMethodDecorator = (
  value: unknown,
  context: ClassDecoratorContext | ClassMethodDecoratorContext,
) => void;

/**
 * Applies a class's deferred member writes at class-decoration time.
 *
 * The store also drains on read, which is what covers a class carrying no class
 * decorator at all. Draining here as well keeps a decorated class fully
 * recorded the moment it is defined, so a target-less read such as
 * `getCustomDecorators()` sees it without anything having read the class first
 * — matching the legacy form, where every write landed eagerly.
 *
 * @param target - The class constructor
 * @param carrier - The `context.metadata` object from the class decorator
 */
function flushCarrier(target: Constructor, carrier: unknown): void {
  for (const write of takePendingFrom(carrier)) {
    write(metadataStore, target);
  }
}

/**
 * Builds a class decorator that writes to the store immediately — a class
 * decorator already holds the constructor, so it needs no deferral. It also
 * drains whatever its members deferred, so any class decorator is sufficient to
 * flush and it does not matter which one runs first.
 *
 * @param write - The store write, given the constructor
 * @returns A standard class decorator
 * @since 0.2.0
 */
export function classDecorator(
  write: (store: MetadataStore, target: Constructor) => void,
): SetuClassDecorator {
  return (value, context): void => {
    const target = value as Constructor;
    flushCarrier(target, requireDecoratorMetadata(context));
    write(metadataStore, target);
  };
}

/**
 * Builds a method decorator that defers its store write until a class decorator
 * supplies the constructor.
 *
 * @param write - The store write, given the constructor and the method name
 * @returns A standard method decorator
 * @since 0.2.0
 */
export function methodDecorator(
  write: (store: MetadataStore, target: Constructor, handler: string) => void,
): SetuMethodDecorator {
  return (_value, context): void => {
    // Applied untyped at CLASS position — which the standard runtime hands a
    // class context, though the decorator's declared type admits only the
    // method kind — the write must not land under the class's own name: a
    // route method may share it, and its record would then be misread as the
    // class-position record. The reserved key (`CLASS_POSITION_KEY`) is what
    // a class declaring a member with exactly that name would collide with —
    // not supported; see {@linkcode CLASS_POSITION_KEY}.
    const appliedKind: string = (context as { readonly kind: string }).kind;
    const handler = appliedKind === 'class' ? CLASS_POSITION_KEY : String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      write(store, target, handler);
    });
  };
}

/**
 * Builds a decorator valid in both the class and the method position.
 *
 * The two positions mean different things — a class-level `@Roles` is the
 * default for every route, a method-level one overrides it — so each gets its
 * own write rather than one write branching internally.
 *
 * @param onClass - The store write for the class position
 * @param onMethod - The store write for the method position
 * @returns A standard class-or-method decorator
 * @since 0.2.0
 */
export function classOrMethodDecorator(
  onClass: (store: MetadataStore, target: Constructor) => void,
  onMethod: (store: MetadataStore, target: Constructor, handler: string) => void,
): SetuClassOrMethodDecorator {
  return (value, context): void => {
    if (context.kind === 'class') {
      const target = value as Constructor;
      flushCarrier(target, requireDecoratorMetadata(context));
      onClass(metadataStore, target);
      return;
    }
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      onMethod(store, target, handler);
    });
  };
}
