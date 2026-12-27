/**
 * `@Transactional(options?)` — runs the decorated method as
 * `transaction()`'s work.
 *
 * The decorator records its options with `mutateMethod` (for
 * `DecoratorPlugin`'s binding pass and its start-time provider walk) AND
 * returns a replacement method. The replacement resolves the database token —
 * `CAPABILITIES.DATABASE`, or `database.<name>` when `database: '<name>'` is
 * given — on the instance's binding and calls the SAME `transaction()` an
 * application calls by hand, so every nesting rule of the real service
 * applies unchanged: a decorated call inside an open transaction of the same
 * service joins it, a throw marks it rollback-only and propagates, and a
 * differing `isolation` throws `NestedTransactionOptionsError`.
 *
 * The method body writes inside the transaction through a nested
 * `this.db.transaction((uow) => …)` (which joins) or by calling other methods
 * that do; `db.getRepository()` keeps writing outside.
 *
 * Only methods returning a `Promise` can be decorated — a type error
 * otherwise. The provider is resolved on the first call through the binding
 * and cached on it.
 *
 * @module
 * @since 0.14.0
 */
import '../metadata/symbol-metadata.ts';

import type {
  ITransactionRunner,
  TransactionIsolationLevel,
  TransactionOptions,
} from '@setu-ts/common';
import { CAPABILITIES, createCapabilityToken, optionChecks } from '@setu-ts/common';

import { rejectably, requireBinding } from '../metadata/method-binding.ts';
import type { InterceptingMethodDecorator } from '../metadata/method-binding.ts';
import { defer } from '../metadata/pending.ts';
import { requireDecoratorMetadata } from '../metadata/symbol-metadata.ts';

const checks = optionChecks('decorator-plugin');

/** The isolation levels a transaction can name. */
const ISOLATION_LEVELS = [
  'read-uncommitted',
  'read-committed',
  'repeatable-read',
  'serializable',
] as const satisfies readonly TransactionIsolationLevel[];

/**
 * Options for {@linkcode Transactional}.
 *
 * @since 0.14.1
 */
export interface TransactionalOptions {
  /**
   * A named database instance: the replacement resolves `database.<name>`
   * instead of the bare `CAPABILITIES.DATABASE` token. The instance is the
   * one `DatabasePlugin({ name })` registered.
   */
  readonly database?: string;
  /**
   * Isolation requested for the transaction; omitted keeps the adapter
   * default. A nested decorated call naming a DIFFERENT isolation from the
   * open transaction it would join throws `NestedTransactionOptionsError`,
   * exactly as a hand-written nested `transaction()` does.
   */
  readonly isolation?: TransactionIsolationLevel;
}

/**
 * Declares that a method runs as one database transaction's work: the
 * transaction commits when the method resolves, rolls back and rethrows when
 * it rejects, and joins a transaction the caller already holds on the same
 * service.
 *
 * @param options - The named database and the requested isolation
 * @returns A standard method decorator; the method must return a `Promise`
 * @throws {Error} At start, when the database token has no provider or its
 *   provider has no `transaction` function; also when `@Transactional` is
 *   applied twice to one method
 * @throws {DecoratedMethodUnboundError} As a rejection, when the method is
 *   called on an instance `DecoratorPlugin` never built
 * @throws {NestedTransactionOptionsError} When a nested decorated call
 *   requests a different isolation from the transaction it joins
 * @example
 * ```typescript
 * import { CAPABILITIES } from '@setu-ts/common';
 * import type { IDatabaseService } from '@setu-ts/database-plugin';
 * import { Inject, Injectable, Transactional } from '@setu-ts/decorator-plugin';
 *
 * interface Order {
 *   readonly id: string;
 *   readonly sku: string;
 * }
 *
 * interface OrderInput {
 *   readonly sku: string;
 * }
 *
 * @Injectable()
 * @Inject(CAPABILITIES.DATABASE)
 * class OrderService {
 *   constructor(readonly db: IDatabaseService) {}
 *
 *   @Transactional({ isolation: 'serializable' })
 *   async place(input: OrderInput): Promise<Order> {
 *     return this.db.transaction((uow) => uow.getRepository<Order>('Order').create(input));
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function Transactional(options: TransactionalOptions = {}): InterceptingMethodDecorator {
  checks.required.object('options', options);
  checks.text('database', options.database);
  checks.oneOf('isolation', options.isolation, ISOLATION_LEVELS);
  const token =
    options.database === undefined
      ? CAPABILITIES.DATABASE
      : createCapabilityToken(`database.${options.database}`);
  const transactionOptions: TransactionOptions | undefined =
    options.isolation === undefined ? undefined : { isolation: options.isolation };
  return <This, Args extends unknown[], R>(
    original: (this: This, ...args: Args) => Promise<R>,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Promise<R>>,
  ): ((this: This, ...args: Args) => Promise<R>) => {
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      store.mutateMethod(target, handler, (meta) => {
        // Every application is recorded in order, so the start walk can
        // refuse a SECOND @Transactional on the same method.
        meta.transactional = [...(meta.transactional ?? []), options];
      });
    });
    return function (this: This, ...args: Args): Promise<R> {
      // The binding and capability refusals are rejections, never
      // synchronous throws.
      return rejectably((): Promise<R> => {
        const binding = requireBinding(this, handler);
        const runner = binding.capability(token) as ITransactionRunner;
        return runner.transaction((): Promise<R> => original.apply(this, args), transactionOptions);
      });
    };
  };
}
