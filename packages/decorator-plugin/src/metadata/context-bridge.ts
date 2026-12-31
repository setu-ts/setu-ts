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
 * A targeted read drains deferred writes for each class whose records it
 * needs. The raw metadata maps and `getCustomDecorators` see member records
 * after a class decorator or a targeted read has applied those writes.
 *
 * Not exported from the package barrel: this is the mechanism, not the surface.
 *
 * @module
 */
import type { Constructor } from '@setu-ts/common';

import { metadataStore } from './metadata-store.ts';
import { requireDecoratorMetadata } from './symbol-metadata.ts';
import type { MetadataStore } from './metadata-store.ts';
import { CLASS_POSITION_KEY, defer, markCopy, takePendingFrom } from './pending.ts';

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
    const carrier = requireDecoratorMetadata(context);
    // Tells which installed copy recorded this class (see `package-copy.ts`).
    // Method decorators do not mark: every copy reads the shared pending list.
    markCopy(carrier);
    flushCarrier(target, carrier);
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
      const carrier = requireDecoratorMetadata(context);
      markCopy(carrier);
      flushCarrier(target, carrier);
      onClass(metadataStore, target);
      return;
    }
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      onMethod(store, target, handler);
    });
  };
}
