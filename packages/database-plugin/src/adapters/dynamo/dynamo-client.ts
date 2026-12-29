import { requestBound } from '../request-bound.ts';
/**
 * Inject-or-lazy loading for the optional DynamoDB AWS SDK.
 *
 * An injected {@linkcode IDynamoClient} never imports the SDK. The lazy arm
 * imports the real `@aws-sdk/client-dynamodb` specifier only when its
 * loader is used, then adapts SDK commands to the structural facade the data
 * source drives.
 *
 * @module
 */
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type {
  DynamoDeleteItemCommandInput,
  DynamoDeleteItemCommandOutput,
  DynamoGetItemCommandInput,
  DynamoGetItemCommandOutput,
  DynamoPutItemCommandInput,
  DynamoPutItemCommandOutput,
  DynamoQueryCommandInput,
  DynamoReadCommandOutput,
  DynamoScanCommandInput,
  DynamoTransactWriteItemsCommandInput,
  DynamoTransactWriteItemsCommandOutput,
  DynamoUpdateItemCommandInput,
  DynamoUpdateItemCommandOutput,
  IDynamoClient,
} from './dynamo-client-types.ts';
import { UnsupportedQueryFeatureError } from '../../errors.ts';

/**
 * AWS client construction settings consumed by the lazy SDK arm.
 *
 * `credentials` remains opaque because the AWS SDK also accepts a credential
 * provider function; it crosses this dependency boundary unchanged.
 *
 * @since 0.2.0
 */
export interface DynamoClientConfiguration {
  /** SDK constructor options, overridden by explicit top-level configuration. */
  readonly clientOptions?: Readonly<Record<string, unknown>>;
  /** The AWS region supplied to `DynamoDBClient`. */
  readonly region?: string;
  /** An optional custom endpoint, such as DynamoDB Local. */
  readonly endpoint?: string;
  /** AWS credentials or an SDK-supported credential provider. */
  readonly credentials?: unknown;
}

/** A native DynamoDB SDK command accepted by {@linkcode DynamoSdkClient}. */
export interface DynamoSdkCommand<TInput, TOutput> {
  /** The command request supplied to the AWS SDK. */
  readonly input: TInput;
  /** The typed AWS SDK response, when a command carries one. */
  readonly output?: TOutput;
}

/** The native DynamoDB SDK client operations driven by the facade. */
export interface DynamoSdkClient {
  /** Sends one DynamoDB command to the configured AWS endpoint. */
  send<TInput, TOutput>(
    command: DynamoSdkCommand<TInput, TOutput>,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<TOutput>;
  /** Releases resources owned by the AWS SDK client. */
  destroy(): void;
}

/** A native DynamoDB SDK command constructor. */
export type DynamoCommandConstructor<TInput, TOutput> = new (
  input: TInput,
) => DynamoSdkCommand<TInput, TOutput>;

/**
 * The native `@aws-sdk/client-dynamodb` module shape adapted by the lazy arm.
 *
 * This is deliberately structural so a test double can implement every
 * command constructor without importing the optional SDK.
 *
 * @since 0.2.0
 */
export interface DynamoSdkModule {
  /** The AWS DynamoDB client constructor. */
  DynamoDBClient: new (configuration: DynamoClientConfiguration) => DynamoSdkClient;
  /** The AWS `QueryCommand` constructor. */
  QueryCommand: DynamoCommandConstructor<DynamoQueryCommandInput, DynamoReadCommandOutput>;
  /** The AWS `ScanCommand` constructor. */
  ScanCommand: DynamoCommandConstructor<DynamoScanCommandInput, DynamoReadCommandOutput>;
  /** The AWS `GetItemCommand` constructor. */
  GetItemCommand: DynamoCommandConstructor<DynamoGetItemCommandInput, DynamoGetItemCommandOutput>;
  /** The AWS `PutItemCommand` constructor. */
  PutItemCommand: DynamoCommandConstructor<DynamoPutItemCommandInput, DynamoPutItemCommandOutput>;
  /** The AWS `UpdateItemCommand` constructor. */
  UpdateItemCommand: DynamoCommandConstructor<
    DynamoUpdateItemCommandInput,
    DynamoUpdateItemCommandOutput
  >;
  /** The AWS `DeleteItemCommand` constructor. */
  DeleteItemCommand: DynamoCommandConstructor<
    DynamoDeleteItemCommandInput,
    DynamoDeleteItemCommandOutput
  >;
  /** The AWS `TransactWriteItemsCommand` constructor. */
  TransactWriteItemsCommand: DynamoCommandConstructor<
    DynamoTransactWriteItemsCommandInput,
    DynamoTransactWriteItemsCommandOutput
  >;
}

/** The deferred client-resolution seam used by the adapter lifecycle. */
export interface DynamoClientLoader {
  /** Resolves a client without forcing the injected arm through an SDK import. */
  load(): Promise<IDynamoClient>;
}

/**
 * Creates the no-import arm of the DynamoDB client seam.
 *
 * @param client - An application-owned structural client facade
 * @returns A loader that resolves the supplied client unchanged
 * @since 0.2.0
 */
export function createInjectedDynamoLoader(client: IDynamoClient): DynamoClientLoader {
  return { load: (): Promise<IDynamoClient> => Promise.resolve(client) };
}

/**
 * Refuses an `endpoint` that is not a valid URL.
 *
 * `endpoint` can be any `http://` or `https://` address: a local emulator,
 * DynamoDB Local in a container, or a self-hosted gateway. Plain `http://` is
 * not encrypted, so an endpoint outside a local or private network should use
 * `https://`. The AWS SDK does not validate the string, so a malformed value
 * would otherwise surface as a confusing transport error; here it is refused
 * by name, with the parser's failure as the cause.
 *
 * @param configuration - The client settings the lazy arm was given
 * @throws {UnsupportedQueryFeatureError} When the endpoint is set and is not
 *   a valid URL
 */
function assertEndpointUrl(configuration: DynamoClientConfiguration): void {
  const endpoint = configuration.endpoint;
  if (endpoint === undefined) return;
  try {
    new URL(endpoint);
  } catch (cause) {
    throw new UnsupportedQueryFeatureError(
      'endpoint',
      'dynamodb',
      `DynamoAdapter endpoint '${endpoint}' is not a valid URL.`,
      { cause },
    );
  }
}

/**
 * Creates the lazy DynamoDB SDK loader.
 *
 * The literal import is deliberately inside `load()`: an application that
 * injects a client never resolves or imports the optional AWS SDK.
 *
 * @param configuration - Settings passed to the native `DynamoDBClient`
 * @returns A loader that imports and adapts the AWS SDK when used
 * @since 0.2.0
 */
export function createLazyDynamoLoader(
  configuration: DynamoClientConfiguration,
): DynamoClientLoader {
  assertEndpointUrl(effectiveConfiguration(configuration));
  return {
    load: async (): Promise<IDynamoClient> => {
      let module: DynamoSdkModule;
      try {
        module = (await import('@aws-sdk/client-dynamodb')) as unknown as DynamoSdkModule;
      } catch (error) {
        throw new OptionalDependencyUnavailableError('@aws-sdk/client-dynamodb', {
          requiredBy: '@setu-ts/database-plugin',
          cause: error,
        });
      }
      return adaptDynamoSdkModule(module, configuration);
    },
  };
}

/**
 * Adapts a native DynamoDB SDK module to the structural client facade.
 *
 * @param module - The native SDK module or a structural test double
 * @param configuration - Settings supplied to the native client constructor
 * @returns The structural client driven by database adapter code
 * @since 0.2.0
 */
export function adaptDynamoSdkModule(
  module: DynamoSdkModule,
  configuration: DynamoClientConfiguration,
): IDynamoClient {
  const effective = effectiveConfiguration(configuration);
  assertEndpointUrl(effective);
  const client = new module.DynamoDBClient(effective);
  return {
    query: (input: DynamoQueryCommandInput, options): Promise<DynamoReadCommandOutput> =>
      client.send(new module.QueryCommand(input), options),
    scan: (input: DynamoScanCommandInput, options): Promise<DynamoReadCommandOutput> =>
      client.send(new module.ScanCommand(input), options),
    getItem: (input: DynamoGetItemCommandInput, options): Promise<DynamoGetItemCommandOutput> =>
      client.send(new module.GetItemCommand(input), options),
    putItem: (input: DynamoPutItemCommandInput, options): Promise<DynamoPutItemCommandOutput> =>
      client.send(new module.PutItemCommand(input), options),
    updateItem: (
      input: DynamoUpdateItemCommandInput,
      options,
    ): Promise<DynamoUpdateItemCommandOutput> =>
      client.send(new module.UpdateItemCommand(input), options),
    deleteItem: (
      input: DynamoDeleteItemCommandInput,
      options,
    ): Promise<DynamoDeleteItemCommandOutput> =>
      client.send(new module.DeleteItemCommand(input), options),
    transactWriteItems: (
      input: DynamoTransactWriteItemsCommandInput,
      options,
    ): Promise<DynamoTransactWriteItemsCommandOutput> =>
      client.send(new module.TransactWriteItemsCommand(input), options),
    destroy: (): void => client.destroy(),
  };
}

/** Resolves SDK options before the endpoint check, including clientOptions.endpoint. */
function effectiveConfiguration(
  configuration: DynamoClientConfiguration,
): DynamoClientConfiguration {
  const { clientOptions, ...top } = configuration;
  return { ...clientOptions, ...top };
}

/** Adds a cancelling deadline to every facade call, including a transaction commit. @internal */
export function boundDynamoClient(client: IDynamoClient, timeout: number): IDynamoClient {
  return {
    query: (input, options) =>
      requestBound(timeout, (signal) => client.query(input, { ...options, ...signal })),
    scan: (input, options) =>
      requestBound(timeout, (signal) => client.scan(input, { ...options, ...signal })),
    getItem: (input, options) =>
      requestBound(timeout, (signal) => client.getItem(input, { ...options, ...signal })),
    putItem: (input, options) =>
      requestBound(timeout, (signal) => client.putItem(input, { ...options, ...signal })),
    updateItem: (input, options) =>
      requestBound(timeout, (signal) => client.updateItem(input, { ...options, ...signal })),
    deleteItem: (input, options) =>
      requestBound(timeout, (signal) => client.deleteItem(input, { ...options, ...signal })),
    transactWriteItems: (input, options) =>
      requestBound(timeout, (signal) =>
        client.transactWriteItems(input, { ...options, ...signal }),
      ),
    destroy: () => client.destroy(),
  };
}
