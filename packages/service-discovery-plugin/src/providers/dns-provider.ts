/**
 * `DnsProvider` — SRV and address-record discovery.
 *
 * This is the one mechanism that cannot be expressed over `fetch`, and it is
 * how Consul DNS, Kubernetes headless services, and ECS Service Connect are
 * actually consumed.
 *
 * @module
 */
import { withDeadline, resolveProbeTiming, deadlineRangeError } from '@setu-ts/common';
import type {
  IDnsResolver,
  IRuntimeServices,
  ServiceInstance,
  SrvRecord,
  Unsubscribe,
} from '@setu-ts/common';
import type { DiscoveryProvider } from '../interfaces/index.ts';
import { checks, readDnsOptions } from '../option-checks.ts';

/** Watch teardown is cancellation by the owner, not a DNS lookup failure. */
const WATCH_STOPPED = Object.freeze({});

/** Options shared by both DNS modes. */
interface DnsProviderCommon {
  /** `{service}` is replaced with the requested name. */
  readonly domainTemplate: string;
  /** Whether resolved instances speak TLS. */
  readonly secure?: boolean;
  /** Milliseconds between watch polls. */
  readonly watchIntervalMs: number;
  /** Bound for a watch tick; default 2000, zero unbounded. */
  readonly resolveTimeoutMs?: number;
}

/**
 * Constructor options.
 *
 * A union rather than an optional `port`, so `'a'` mode cannot be constructed
 * without one and there is no runtime fallback to leave untested.
 *
 * @since 0.2.0
 */
export type DnsProviderOptions =
  | (DnsProviderCommon & {
      /** Read SRV records, honoring RFC 2782 priority tiers. */
      readonly mode: 'srv';
      /**
       * Look up the SRV targets with the same resolver and return addresses, so
       * a name only that resolver knows can be reached. Without it, and always
       * with `secure`, an instance's host is the target's name: a certificate is
       * checked against the name. The plugin sets it when `servers` is given.
       *
       * @since 0.15.0
       */
      readonly resolveTargets?: boolean;
    })
  | (DnsProviderCommon & {
      /** Read address records. */
      readonly mode: 'a';
      /** Port every resolved address is reached on — DNS carries none. */
      readonly port: number;
    });

/**
 * Keeps only the records in the numerically lowest priority tier.
 *
 * RFC 2782 says a client contacts the lowest-priority tier first and
 * distributes across it by weight. Ignoring priority would spread traffic
 * across a primary and its designated fallback simultaneously — the opposite
 * of what the zone author asked for.
 *
 * @param records - Every SRV record returned
 * @returns The lowest-priority tier, or an empty list
 * @since 0.2.0
 */
export function lowestPriorityTier(records: readonly SrvRecord[]): readonly SrvRecord[] {
  if (records.length === 0) {
    return [];
  }
  const lowest = records.reduce(
    (min, record) => (record.priority < min ? record.priority : min),
    records[0].priority,
  );
  return records.filter((record) => record.priority === lowest);
}

/**
 * Resolves services through DNS.
 *
 * @since 0.2.0
 */
export class DnsProvider implements DiscoveryProvider {
  /** Backend id. */
  readonly kind = 'dns';

  readonly #resolver: IDnsResolver;
  readonly #runtime: IRuntimeServices;
  readonly #options: DnsProviderOptions;

  /**
   * @param resolver - The DNS resolver from `IRuntimeServices.dns`
   * @param runtime - Supplies timers for the poll
   * @param options - Mode, template, port, and poll interval
   * @throws {RangeError} When resolveTimeoutMs is outside the runtime timer range
   */
  constructor(resolver: IDnsResolver, runtime: IRuntimeServices, options: DnsProviderOptions) {
    const checked = readDnsOptions(options);
    const domainTemplate = checks.required.text('domainTemplate', checked.domainTemplate);
    const watchIntervalMs = checks.required.timerMs('watchIntervalMs', options.watchIntervalMs, {
      zero: false,
    });
    const resolveTimeoutMs =
      options.resolveTimeoutMs === undefined ? 2000 : options.resolveTimeoutMs;
    const refusal = deadlineRangeError('resolveTimeoutMs', resolveTimeoutMs);
    if (refusal !== null) throw refusal;
    this.#resolver = resolver;
    this.#runtime = runtime;
    const common = {
      domainTemplate,
      ...(checked.secure === undefined ? {} : { secure: checked.secure }),
      watchIntervalMs,
      ...(options.resolveTimeoutMs === undefined ? {} : { resolveTimeoutMs }),
    };
    this.#options =
      checked.mode === 'a'
        ? { ...common, mode: 'a', port: checked.port }
        : { ...common, mode: 'srv', resolveTargets: readResolveTargets(options) };
  }

  /**
   * Substitutes the service name into the configured template.
   *
   * @param serviceName - Logical service name
   * @returns The hostname to query
   */
  domainFor(serviceName: string): string {
    return this.#options.domainTemplate.replaceAll('{service}', serviceName);
  }

  #lastFailure: { error: unknown } | undefined;
  /** Raw resolver work survives caller cancellation; only one per name is pending. */
  readonly #pending = new Map<string, Promise<readonly ServiceInstance[]>>();

  /** Reachability from the last lookup; absent names are successful answers. */
  isHealthy(): Promise<boolean> {
    return this.#lastFailure === undefined
      ? Promise.resolve(true)
      : Promise.reject(this.#lastFailure.error);
  }

  async resolve(serviceName: string, signal?: AbortSignal): Promise<readonly ServiceInstance[]> {
    return await this.#resolveLookup(
      signal?.aborted ? Promise.resolve([]) : this.#pendingLookup(serviceName),
      signal,
    );
  }

  #pendingLookup(serviceName: string): Promise<readonly ServiceInstance[]> {
    const existing = this.#pending.get(serviceName);
    if (existing !== undefined) return existing;
    const lookup = this.#lookup(serviceName);
    this.#pending.set(serviceName, lookup);
    const settled = (): void => {
      this.#pending.delete(serviceName);
    };
    void lookup.then(settled, settled);
    return lookup;
  }

  async #resolveLookup(
    lookup: Promise<readonly ServiceInstance[]>,
    signal?: AbortSignal,
  ): Promise<readonly ServiceInstance[]> {
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      const instances =
        signal === undefined
          ? await lookup
          : await Promise.race([
              lookup,
              new Promise<never>((_, reject) => {
                onAbort = () => reject(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted) onAbort();
              }),
            ]);
      this.#lastFailure = undefined;
      return instances;
    } catch (error) {
      if (signal?.aborted && signal.reason === WATCH_STOPPED) throw error;
      if (!signal?.aborted && isNameAbsent(error)) {
        this.#lastFailure = undefined;
        return [];
      }
      this.#lastFailure = { error };
      throw error;
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
  }

  async #lookup(serviceName: string): Promise<readonly ServiceInstance[]> {
    const domain = this.domainFor(serviceName);
    const secure = this.#options.secure ?? false;

    if (this.#options.mode === 'a') {
      const addresses = await this.#resolver.resolveHost(domain);
      const port = this.#options.port;
      return addresses.map((address) => ({
        id: `${address}:${port}`,
        serviceName,
        host: address,
        port,
        secure,
      }));
    }

    const records = lowestPriorityTier(await this.#resolver.resolveSrv(domain)).map((record) => ({
      ...record,
      host: record.host.replace(/\.$/, ''),
    }));
    if (this.#options.resolveTargets === true && !secure) {
      return await this.#resolveTargets(serviceName, records);
    }
    return records.map((record) => {
      const { host } = record;
      return {
        id: `${host}:${record.port}`,
        serviceName,
        host,
        port: record.port,
        secure,
        // The zone's own weighting, so `'weighted-random'` honors it with no
        // extra configuration surface.
        weight: record.weight,
      };
    });
  }

  /**
   * Looks up each SRV target once. A target that cannot be looked up is left
   * out while another one gives an address. When none does, a failure is thrown,
   * so a failed lookup is not taken for an empty service.
   */
  async #resolveTargets(
    serviceName: string,
    records: readonly SrvRecord[],
  ): Promise<readonly ServiceInstance[]> {
    const targets = [...new Set(records.map((record) => record.host))];
    const answers = await Promise.allSettled(
      targets.map((target) => this.#resolver.resolveHost(target)),
    );
    const failures = answers.flatMap((answer) =>
      answer.status === 'rejected' ? [answer.reason as unknown] : [],
    );
    if (!answers.some((answer) => answer.status === 'fulfilled' && answer.value.length > 0)) {
      const failure = failures.find((reason) => !isNameAbsent(reason));
      if (failure !== undefined) throw failure;
      if (failures.length > 0 && failures.length === answers.length) throw failures[0];
    }
    return records.flatMap((record) => {
      const answer = answers[targets.indexOf(record.host)]!;
      if (answer.status === 'rejected') return [];
      return answer.value.map((address) => ({
        id: `${address}:${record.port}`,
        serviceName,
        host: address,
        port: record.port,
        secure: false,
        // The record's weight belongs to the target, not to each of its addresses.
        weight: record.weight / answer.value.length,
      }));
    });
  }

  /**
   * Polls at `watchIntervalMs`, firing only when the instance list changed.
   *
   * DNS has no push channel. Polling is the honest implementation: a `watch()`
   * that never fires would be worse than a documented interval. After a deadline,
   * ticks still wait for the one raw resolver lookup to settle before starting another.
   */
  watch(
    serviceName: string,
    listener: (instances: readonly ServiceInstance[]) => void,
  ): Promise<Unsubscribe> {
    let last = '';
    let stopped = false;
    let inFlight = false;
    let active: AbortController | undefined;
    let raw: Promise<readonly ServiceInstance[]> | undefined;
    const tick = async (): Promise<void> => {
      if (stopped || inFlight || raw !== undefined) return;
      inFlight = true;
      const local = new AbortController();
      active = local;
      const ms = this.#options.resolveTimeoutMs ?? 2000;
      const lookup = this.#pendingLookup(serviceName);
      raw = lookup;
      const settled = (): void => {
        if (raw === lookup) raw = undefined;
      };
      void lookup.then(settled, settled);
      try {
        const instances = await withDeadline(
          (signal) => this.#resolveLookup(lookup, AbortSignal.any([signal, local.signal])),
          {
            timeoutMs: ms,
            timing: resolveProbeTiming(this.#runtime),
            onTimeout: () =>
              new Error(
                `dns discovery did not answer the read for '${serviceName}' within ${ms} ms`,
              ),
          },
        );
        const fingerprint = JSON.stringify(instances);
        if (!stopped && fingerprint !== last) {
          last = fingerprint;
          listener(instances);
        }
      } catch {
        // The lookup records its outcome for the health indicator; keep the last list.
      } finally {
        inFlight = false;
      }
    };
    const handle = this.#runtime.setInterval(() => {
      void tick();
    }, this.#options.watchIntervalMs);
    void tick();
    return Promise.resolve(() => {
      stopped = true;
      this.#runtime.clearInterval(handle);
      active?.abort(WATCH_STOPPED);
    });
  }
}

/** Reads the SRV arm's `resolveTargets`, off when it is left out. */
function readResolveTargets(options: DnsProviderOptions): boolean {
  if (options.mode !== 'srv') return false;
  return checks.boolean('resolveTargets', options.resolveTargets) ?? false;
}

/**
 * Whether DNS says the name or record type is absent, through at most five
 * cause/member edges and 64 nodes. Every aggregate member must say absent;
 * truncation, an empty aggregate or any other failure is not absence.
 * @param error - DNS rejection, possibly wrapped by the runtime
 * @returns Whether the name is absent
 * @internal
 */
export function isNameAbsent(error: unknown): boolean {
  let remaining = 64;
  const visit = (current: unknown, depth: number): boolean => {
    if (depth > 5 || --remaining < 0) return false;
    if (current === null || typeof current !== 'object') return false;
    const record = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (record.code !== undefined && record.code !== 'ENOTFOUND' && record.code !== 'ENODATA')
      return false;
    if (current instanceof AggregateError) {
      const members: unknown[] = current.errors;
      return (
        members.length > 0 &&
        members.length <= remaining &&
        members.every((member) => visit(member, depth + 1))
      );
    }
    // An explicit failure code must not be hidden by an absent nested cause.
    if (record.code !== undefined) return record.code === 'ENOTFOUND' || record.code === 'ENODATA';
    if (record.name === 'NotFound') return true;
    return visit(record.cause, depth + 1);
  };
  return visit(error, 0);
}
