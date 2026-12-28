import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { LoadBalanceStrategy } from '@setu-ts/common';
import type { DiscoveryProvider, IDiscoveryHttp } from './interfaces/index.ts';

/** Shared service-discovery option checks. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('service-discovery-plugin');

/** The selection strategies a `strategy` option may name. @since 0.15.0 */
export const STRATEGIES: readonly LoadBalanceStrategy[] = [
  'round-robin',
  'random',
  'weighted-random',
];

/** Input shape for {@linkcode readStaticServices} entries, before checking. @since 0.15.0 */
interface StaticServiceInput {
  readonly id?: unknown;
  readonly host?: unknown;
  readonly port?: unknown;
  readonly secure?: unknown;
  readonly weight?: unknown;
  readonly tags?: unknown;
  readonly metadata?: unknown;
}

/** Checks one static service definition; `name` is its place, such as `services.billing[0]`. */
function checkStaticService(name: string, value: unknown): void {
  const definition = checks.required.object<StaticServiceInput>(
    name,
    value as StaticServiceInput | null | undefined,
  );
  checks.required.text(`${name}.host`, definition.host);
  checks.required.number(`${name}.port`, definition.port, { min: 1, max: 65535, integer: true });
  checks.text(`${name}.id`, definition.id);
  checks.boolean(`${name}.secure`, definition.secure);
  checks.number(`${name}.weight`, definition.weight);
  checks.textList(`${name}.tags`, definition.tags);
  checks.record(
    `${name}.metadata`,
    definition.metadata as Readonly<Record<string, unknown>> | null | undefined,
  );
}

/**
 * Checks a `services` record, whose entries are lists of static service
 * definitions. An empty record and an empty list are legal. The provider keeps
 * reading the object it was given.
 *
 * @param services - The `services` option
 * @throws {TypeError | RangeError} If the record, a list, or a definition is malformed
 * @since 0.15.0
 */
export function readStaticServices(services: unknown): void {
  const record = checks.required.record<unknown>(
    'services',
    services as Readonly<Record<string, unknown>> | null | undefined,
  );
  for (const [name, list] of Object.entries(record)) {
    if (!Array.isArray(list)) {
      throw new TypeError(
        `service-discovery-plugin: 'services.${name}' must be a list of service definitions; received ${describeValueKind(list)}. For one entry, use [value].`,
      );
    }
    for (let index = 0; index < list.length; index++) {
      checkStaticService(`services.${name}[${index}]`, list[index]);
    }
  }
}

/**
 * Reads the `http` seam: an object with `request` and `stream` methods, which
 * are called on it.
 */
function readHttp(value: unknown): IDiscoveryHttp | undefined {
  const http = checks.object<IDiscoveryHttp>('http', value as IDiscoveryHttp | null | undefined);
  if (http === undefined) return undefined;
  checks.required.func('http.request', http.request);
  checks.required.func('http.stream', http.stream);
  return http;
}

/** Input shape for {@linkcode readConsulOptions}, before checking. @since 0.15.0 */
interface ConsulOptionInput {
  readonly address?: unknown;
  readonly token?: unknown;
  readonly datacenter?: unknown;
  readonly secure?: unknown;
  readonly http?: unknown;
}

/** Checked Consul options, in the shape the provider reads. @since 0.15.0 */
export interface CheckedConsulOptions {
  /** Base URL of the Consul agent. */
  readonly address: string;
  /** ACL token, sent as `X-Consul-Token`. */
  readonly token?: string;
  /** Datacenter, sent as `?dc=`. */
  readonly datacenter?: string;
  /** Whether resolved instances speak TLS. */
  readonly secure?: boolean;
  /** Overrides the default `fetch`-backed HTTP seam. */
  readonly http?: IDiscoveryHttp;
}

/**
 * Checks Consul options.
 *
 * @param options - The Consul arm, or a `ConsulProvider` constructor argument
 * @returns The checked options, leaving `undefined` members out
 * @throws {TypeError} If a member is malformed
 * @since 0.15.0
 */
export function readConsulOptions(options: ConsulOptionInput): CheckedConsulOptions {
  const checked = checks.required.object('options', options);
  const address = checks.required.text('address', checked.address);
  const token = checks.text('token', checked.token);
  const datacenter = checks.text('datacenter', checked.datacenter);
  const secure = checks.boolean('secure', checked.secure);
  const http = readHttp(checked.http);
  return {
    address,
    ...(token === undefined ? {} : { token }),
    ...(datacenter === undefined ? {} : { datacenter }),
    ...(secure === undefined ? {} : { secure }),
    ...(http === undefined ? {} : { http }),
  };
}

/** Input shape for {@linkcode readKubernetesOptions}, before checking. @since 0.15.0 */
interface KubernetesOptionInput {
  readonly namespace?: unknown;
  readonly apiServer?: unknown;
  readonly token?: unknown;
  readonly portName?: unknown;
  readonly secure?: unknown;
  readonly http?: unknown;
}

/** Checked Kubernetes options, in the shape the provider reads. @since 0.15.0 */
export interface CheckedKubernetesOptions {
  /** Namespace the services live in. */
  readonly namespace: string;
  /** API server base URL, when one was given. */
  readonly apiServer?: string;
  /** Bearer token used verbatim. */
  readonly token?: string;
  /** Selects the `ports[]` entry by name. */
  readonly portName?: string;
  /** Whether resolved instances speak TLS. */
  readonly secure?: boolean;
  /** Overrides the default `fetch`-backed HTTP seam. */
  readonly http?: IDiscoveryHttp;
}

/**
 * Checks Kubernetes options. `apiServer` stays optional here: the plugin arm
 * may fall back to the in-cluster environment, while the provider constructor
 * requires it.
 *
 * @param options - The Kubernetes arm, or a `KubernetesProvider` constructor argument
 * @returns The checked options, leaving `undefined` members out
 * @throws {TypeError} If a member is malformed
 * @since 0.15.0
 */
export function readKubernetesOptions(options: KubernetesOptionInput): CheckedKubernetesOptions {
  const checked = checks.required.object('options', options);
  const namespace = checks.required.text('namespace', checked.namespace);
  const apiServer = checks.text('apiServer', checked.apiServer);
  const token = checks.text('token', checked.token);
  const portName = checks.text('portName', checked.portName);
  const secure = checks.boolean('secure', checked.secure);
  const http = readHttp(checked.http);
  return {
    namespace,
    ...(apiServer === undefined ? {} : { apiServer }),
    ...(token === undefined ? {} : { token }),
    ...(portName === undefined ? {} : { portName }),
    ...(secure === undefined ? {} : { secure }),
    ...(http === undefined ? {} : { http }),
  };
}

/** Input shape for {@linkcode readDnsOptions}, before checking. @since 0.15.0 */
interface DnsOptionInput {
  readonly mode?: unknown;
  readonly port?: unknown;
  readonly domainTemplate?: unknown;
  readonly secure?: unknown;
}

/** Checked DNS options in SRV mode. @since 0.15.0 */
export interface CheckedSrvDnsOptions {
  /** Query `SRV` records. */
  readonly mode: 'srv';
  /** `{service}` is replaced with the requested name, when given. */
  readonly domainTemplate?: string;
  /** Whether resolved instances speak TLS. */
  readonly secure?: boolean;
}

/** Checked DNS options in address mode. @since 0.15.0 */
export interface CheckedADnsOptions {
  /** Query `A`/`AAAA` records. */
  readonly mode: 'a';
  /** Port every resolved address is reached on. */
  readonly port: number;
  /** `{service}` is replaced with the requested name, when given. */
  readonly domainTemplate?: string;
  /** Whether resolved instances speak TLS. */
  readonly secure?: boolean;
}

/** Checked DNS options, by mode. @since 0.15.0 */
export type CheckedDnsOptions = CheckedSrvDnsOptions | CheckedADnsOptions;

/**
 * Reads a `domainTemplate`: text that must contain the `{service}` placeholder.
 *
 * @param value - The configured template
 * @returns The template, or `undefined` when left out
 * @throws {TypeError} If the value is not text
 * @throws {RangeError} If the text has no `{service}` placeholder
 * @since 0.15.0
 */
function readDomainTemplate(value: unknown): string | undefined {
  const template = checks.text('domainTemplate', value);
  if (template !== undefined && !template.includes('{service}')) {
    throw new RangeError(
      "service-discovery-plugin: 'domainTemplate' must contain {service}, which is replaced with the requested name.",
    );
  }
  return template;
}

/**
 * Checks DNS options. `port` is required only in `'a'` mode; `domainTemplate`
 * stays optional here because the plugin arm supplies a default.
 *
 * @param options - The DNS arm, or a `DnsProvider` constructor argument
 * @returns The checked options, leaving `undefined` members out
 * @throws {TypeError | RangeError} If a member is malformed
 * @since 0.15.0
 */
export function readDnsOptions(options: DnsOptionInput): CheckedDnsOptions {
  const checked = checks.required.object('options', options);
  const mode = checks.required.oneOf('mode', checked.mode, ['a', 'srv'] as const);
  const domainTemplate = readDomainTemplate(checked.domainTemplate);
  const secure = checks.boolean('secure', checked.secure);
  if (mode === 'a') {
    const port = checks.required.number('port', checked.port, {
      min: 1,
      max: 65535,
      integer: true,
    });
    return {
      mode,
      port,
      ...(domainTemplate === undefined ? {} : { domainTemplate }),
      ...(secure === undefined ? {} : { secure }),
    };
  }
  return {
    mode,
    ...(domainTemplate === undefined ? {} : { domainTemplate }),
    ...(secure === undefined ? {} : { secure }),
  };
}

/** Input shape for {@linkcode readCustomOptions}, before checking. @since 0.15.0 */
interface CustomOptionInput {
  readonly discovery?: unknown;
}

/** Checked custom options: the provider object as supplied. @since 0.15.0 */
export interface CheckedCustomOptions {
  /** The provider, used as supplied. */
  readonly discovery: DiscoveryProvider;
}

/**
 * Checks custom options: `discovery` is required, and its `resolve` and
 * `watch` are functions. It is returned as supplied, so its methods keep their
 * receiver.
 *
 * @param options - The custom arm
 * @returns The checked options, with the provider object as supplied
 * @throws {TypeError} If `discovery`, `resolve`, or `watch` is malformed
 * @since 0.15.0
 */
export function readCustomOptions(options: CustomOptionInput): CheckedCustomOptions {
  const checked = checks.required.object('options', options);
  const discovery = checked.discovery as DiscoveryProvider;
  // A function that carries the methods works and stays accepted.
  if (typeof discovery !== 'function' || !('resolve' in discovery)) {
    checks.required.object('discovery', discovery);
  }
  checks.required.func('discovery.resolve', discovery.resolve);
  checks.required.func('discovery.watch', discovery.watch);
  return { discovery };
}
