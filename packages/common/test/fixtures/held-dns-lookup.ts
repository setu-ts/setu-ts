/**
 * Holds every host lookup of this process until the test lets it fail, so a
 * test decides WHEN a connection attempt fails instead of racing the network.
 *
 * @module
 */
import dns from 'node:dns';
import { vi } from 'vitest';

/** The held lookups. */
export interface HeldLookups {
  /** Lookups waiting for {@linkcode HeldLookups.fail}. */
  readonly waiting: number;
  /** Fails every waiting lookup, and each later one at once. */
  fail(): void;
  /** Puts the real lookup back. */
  restore(): void;
}

/**
 * Replaces `dns.lookup`, which `node:net` reads for each connection.
 *
 * @returns The control of the held lookups
 */
export function holdDnsLookups(): HeldLookups {
  let failing = false;
  const waiting: (() => void)[] = [];
  const spy = vi.spyOn(dns, 'lookup').mockImplementation(((host: string, ...rest: unknown[]) => {
    const done = rest.at(-1) as (error: Error) => void;
    const fail = (): void =>
      done(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }));
    if (failing) queueMicrotask(fail);
    else waiting.push(fail);
  }) as never);
  return {
    get waiting() {
      return waiting.length;
    },
    fail(): void {
      failing = true;
      for (const lookup of waiting.splice(0)) lookup();
    },
    restore(): void {
      spy.mockRestore();
    },
  };
}
