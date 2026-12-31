/**
 * The deferred-write accumulator standard member decorators record into.
 *
 * Split out from `context-bridge.ts` so the dependency graph stays acyclic
 * (AI_GUIDELINES §11.3): `metadata-store.ts` drains through this module, and
 * `context-bridge.ts` records through it, so neither has to import the other.
 * The only reference to `MetadataStore` here is `import type`, which is erased
 * at runtime and creates no import cycle.
 *
 * Not exported from the package barrel — this is the mechanism, not the surface.
 *
 * @module
 */
import type { Constructor } from '@setu-ts/common';

import { VERSION } from '../version.ts';
import type { MetadataStore } from './metadata-store.ts';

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

/**
 * A store write captured by a member decorator and replayed once the class is
 * read.
 *
 * @since 0.2.0
 */
export type PendingWrite = (store: MetadataStore, target: Constructor) => void;

/**
 * The shape `context.metadata` presents. Declared structurally rather than
 * imported so this module does not depend on which TypeScript lib version
 * supplies `DecoratorMetadata`.
 *
 * @since 0.2.0
 */
export type MetadataCarrier = Record<PropertyKey, unknown>;

/**
 * Key under which pending writes accumulate on the standard `context.metadata`
 * object.
 *
 * Registered with `Symbol.for` rather than `Symbol()` so the key compares equal
 * across two copies of this package sharing one process — the same reasoning as
 * `CONTEXT_PARAMETER_MARKER` (M64) and `SECURITY_METADATA` in
 * `@setu-ts/common`. A copy-local key would accumulate writes the other copy's
 * store could never find, and every route would vanish with nothing logged.
 */
const PENDING_KEY: symbol = Symbol.for('@setu-ts/decorator-plugin:pending-writes');

/** `Symbol.for`, so that every copy of the package finds the same list. */
const COPIES_KEY: symbol = Symbol.for('@setu-ts/decorator-plugin:copies');

/** This copy. The object itself is compared; the version is for a message. */
export const THIS_COPY: { readonly version: string } = Object.freeze({ version: VERSION });

/**
 * Reads the copies that recorded a class.
 *
 * @param carrier - The class's own metadata object
 * @returns Its own list, never an inherited one, or `null` without one
 */
export function ownCopies(carrier: MetadataCarrier): unknown[] | null {
  const copies: unknown = Object.getOwnPropertyDescriptor(carrier, COPIES_KEY)?.value;
  return Array.isArray(copies) ? copies : null;
}

/**
 * Gives a carrier a property of its own. An assignment would throw when the
 * base class's metadata, which the carrier may inherit from, is frozen.
 */
function setOwn(carrier: MetadataCarrier, key: symbol, value: unknown): void {
  Object.defineProperty(carrier, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Notes on a class's metadata object that this copy holds its records. A
 * custom decorator may have frozen the object, which then stays as it is.
 *
 * @param carrier - The class's own metadata object
 */
export function markCopy(carrier: MetadataCarrier): void {
  if (!Object.isExtensible(carrier)) return;
  const copies = ownCopies(carrier);
  if (copies === null) setOwn(carrier, COPIES_KEY, [THIS_COPY]);
  else if (!copies.includes(THIS_COPY)) copies.push(THIS_COPY);
}

/**
 * Resolves the key a class's decorator metadata is installed under.
 *
 * **The fallback arm is load-bearing on Node, not defensive.** Measured on Node
 * v24 running the generated project's own runner (`tsx`): `Symbol.metadata` is
 * `undefined` there, because V8 has not shipped decorators, and the transform
 * installs the metadata object under `Symbol.for('Symbol.metadata')` instead —
 * the registered symbol this falls back to. Deno defines the well-known symbol
 * and uses that. Both were confirmed by reading the class's own symbol keys.
 *
 * So collapsing this to `Symbol.metadata` would leave every Node project unable
 * to find any decorator metadata, while the Deno suite stayed green. It is a
 * separate function rather than an inline `??` so both arms are reachable from
 * a test on either runtime.
 *
 * @param symbolCtor - The `Symbol` constructor to read from
 * @returns The well-known symbol when the runtime defines one, else the
 * registered symbol the downlevel transform uses
 * @since 0.2.0
 */
export function resolveMetadataSymbol(symbolCtor: { readonly metadata?: symbol }): symbol {
  return symbolCtor.metadata ?? Symbol.for('Symbol.metadata');
}

/** The key this runtime's decorator transform installs metadata under. */
const METADATA_SYMBOL: symbol = resolveMetadataSymbol(
  Symbol as unknown as { readonly metadata?: symbol },
);

/**
 * Reads a carrier's OWN pending list, never an inherited one.
 *
 * **The own-property check is load-bearing on Node, not defensive.** The TC39
 * proposal links a subclass's `context.metadata` to its superclass's by
 * PROTOTYPE, and the two supported runtimes disagree: measured on Deno 2.9.5 a
 * subclass carrier's prototype is `null`, while on Node v24 under `tsx`
 * `Object.getPrototypeOf(child) === parent` holds, matching the proposal.
 *
 * Reading through the chain would therefore let a subclass's member decorator
 * append onto its PARENT's array, so a later drain of either class would replay
 * the other's writes against the wrong constructor — a base controller's routes
 * landing on its subclass, or the reverse. Invisible to a Deno-only suite, which
 * is why `pending.test.ts` builds the prototype chain by hand with
 * `Object.create` rather than relying on the runtime to produce one.
 *
 * @param carrier - The metadata carrier to read
 * @returns The carrier's own pending list, or `null` when it has none of its own
 */
export function ownPending(carrier: MetadataCarrier): PendingWrite[] | null {
  if (!Object.prototype.hasOwnProperty.call(carrier, PENDING_KEY)) {
    return null;
  }
  const pending = carrier[PENDING_KEY];
  return Array.isArray(pending) ? (pending as PendingWrite[]) : null;
}

/**
 * Records a store write from a member decorator, to be replayed when the class
 * is first read.
 *
 * Writes replay in the order they were deferred, which is the order the
 * decorators evaluated — bottom-up within a member, and in source order across
 * members. That ordering is observable (two HTTP verb decorators on one method
 * produce two routes, in that order), so it is preserved rather than normalized.
 *
 * @param metadata - The `context.metadata` object handed to the member decorator
 * @param write - The store write to replay against the constructor
 * @since 0.2.0
 */
export function defer(metadata: MetadataCarrier, write: PendingWrite): void {
  const existing = ownPending(metadata);
  if (existing !== null) {
    existing.push(write);
    return;
  }
  setOwn(metadata, PENDING_KEY, [write]);
}

/**
 * Removes and returns every write a class's member decorators deferred, reading
 * the accumulator straight off the class via `Symbol.metadata`.
 *
 * This is why the bridge needs no cooperation from the class decorator: the
 * standard runtime installs `context.metadata` on the constructor itself, so
 * the pending writes are reachable from the class alone. The store drains on
 * read, so a class carrying member decorators but NO class decorator is
 * recorded on any TARGETED read — which is every path the plugin takes. See
 * `context-bridge.ts` for the one case that differs from the legacy form.
 *
 * Splices rather than copying, so a write is applied exactly once no matter how
 * many times the class is read.
 *
 * @param target - The class constructor
 * @returns The deferred writes, in the order they were deferred
 * @since 0.2.0
 */
export function takePending(target: Constructor): readonly PendingWrite[] {
  const own = Object.getOwnPropertyDescriptor(target, METADATA_SYMBOL);
  return takePendingFrom(own?.value);
}

/**
 * Reads a class's OWN metadata carrier — the object the decorator runtime
 * installed on the constructor — without walking the prototype chain.
 *
 * The own-property read is the same rule {@linkcode ownPending} applies to the
 * pending list: a subclass carrier may chain to its base's carrier by
 * prototype, so an inherited carrier would misread the base's decorator
 * records as the subclass's own.
 *
 * @param target - The class constructor
 * @returns The carrier installed on the class itself, or `null` when the class
 *   carries no own metadata object
 * @since 0.15.0
 */
export function ownCarrier(target: Constructor): MetadataCarrier | null {
  const own = Object.getOwnPropertyDescriptor(target, METADATA_SYMBOL);
  const carrier: unknown = own?.value;
  if (typeof carrier !== 'object' || carrier === null) {
    return null;
  }
  return carrier as MetadataCarrier;
}

/** Returns the constructor chain, nearest class first. */
export function constructorChain(target: Constructor): Constructor[] {
  const chain: Constructor[] = [];
  for (
    let c: unknown = target;
    typeof c === 'function' && c !== Function.prototype;
    c = Object.getPrototypeOf(c)
  ) {
    chain.push(c as Constructor);
  }
  return chain;
}

/**
 * Removes and returns the deferred writes held by a metadata carrier directly.
 *
 * A class decorator must drain through this rather than through
 * {@linkcode takePending}: the runtime installs the metadata object on the
 * constructor only AFTER every decorator has run, so at class-decoration time
 * `Class[Symbol.metadata]` is still absent and the carrier is reachable only as
 * `context.metadata`.
 *
 * @param carrier - The `context.metadata` object, or anything else
 * @returns The deferred writes, in the order they were deferred
 * @since 0.2.0
 */
export function takePendingFrom(carrier: unknown): readonly PendingWrite[] {
  if (typeof carrier !== 'object' || carrier === null) {
    return [];
  }
  const pending = ownPending(carrier as MetadataCarrier);
  if (pending === null || pending.length === 0) {
    return [];
  }
  markCopy(carrier as MetadataCarrier);
  return pending.splice(0, pending.length);
}
