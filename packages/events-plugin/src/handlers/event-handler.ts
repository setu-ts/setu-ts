/**
 * Class-based event handler adapter.
 *
 * @module
 */
import type { IDomainEvent, IEventBus, Unsubscribe } from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';

const checks = optionChecks('events-plugin');

/**
 * Class-based event handler interface.
 *
 * @typeParam T - The event payload type
 * @since 0.1.0
 */
export interface IEventHandler<T = unknown> {
  handle(event: IDomainEvent<T>): void | Promise<void>;
}

/**
 * Checks a handler instance. Its method is still looked up for each event.
 *
 * @param name - The option's name, for the message
 * @param handler - The handler as given
 * @returns The same handler
 * @throws {TypeError} When it has no `handle` method
 * @since 0.15.0
 * @internal
 */
export function checkEventHandler<T>(name: string, handler: IEventHandler<T>): IEventHandler<T> {
  // A function that carries a `handle` method works and stays accepted.
  if (typeof handler !== 'function') {
    checks.required.object(name, handler);
  }
  checks.required.func(`${name}.handle`, handler.handle);
  return handler;
}

/**
 * Adapts a class-based handler to the `EventHandler` function signature and
 * subscribes it to the bus. Returns the `Unsubscribe` function.
 *
 * @typeParam T - The event payload type
 * @param bus - The event bus to subscribe to
 * @param type - Event type name
 * @param handler - Class-based handler instance
 * @returns Unsubscribe function
 * @since 0.1.0
 */
export function subscribeHandler<T>(
  bus: IEventBus,
  type: string,
  handler: IEventHandler<T>,
): Unsubscribe {
  checkEventHandler('handler', handler);
  return bus.subscribe<T>(type, (event) => handler.handle(event as IDomainEvent<T>));
}
