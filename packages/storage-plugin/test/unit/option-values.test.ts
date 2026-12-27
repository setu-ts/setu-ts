/**
 * What each storage option accepts, member by member.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  AzureBlobProviderOptions,
  GcsProviderOptions,
  LocalStorageProviderOptions,
  S3ProviderOptions,
  StoragePluginOptions,
  UploadMiddlewareOptions,
} from '../../src/interfaces/index.ts';
import { createUploadMiddleware } from '../../src/middleware/upload-middleware.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';
import { createProvider, StoragePlugin } from '../../src/plugin/storage-plugin.ts';
import { StorageService } from '../../src/services/storage-service.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** How one options member is read, and what it accepts. */
interface Checked {
  readonly kind: Parameters<typeof refusedValues>[0];
  /** An accepted value. */
  readonly control: unknown;
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values accepted beyond the check's own. */
  readonly accept?: readonly string[];
  /** Labels among the check's accepted values that are refused here. */
  readonly refuseAlso?: readonly string[];
  /** The member's name in the message, when it differs. */
  readonly named?: string;
}

/** A member with no check here, and why. */
type Case = Checked | { readonly skip: string };

function make(entry: { make: () => unknown }): unknown {
  const value = entry.make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

function messageOf(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One interface's members: each accepts its control and refuses every other odd value. */
function optionCases<T>(title: string, cases: Record<keyof Required<T>, Case>): void {
  describe(title, () => {
    for (const [member, row] of Object.entries<Case>(cases)) {
      if ('skip' in row) continue;
      const refused = [
        ...refusedValues(row.kind, row.accept),
        ...oddValues.filter(({ label }) => row.refuseAlso?.includes(label) === true),
      ];
      it(`${member} accepts a correct value`, () => {
        expect(messageOf(() => row.build(row.control))).toBeUndefined();
      });
      it.each(refused)(`${member} refuses $label`, (entry) => {
        const message = messageOf(() => row.build(make(entry)));
        expect(message).toContain(row.named ?? member);
        expect(message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

/** Builds the plugin with one member of an arm's `options` replaced. */
function arm(provider: string, base: Record<string, unknown>, member: string) {
  return (value: unknown): unknown =>
    StoragePlugin({
      provider,
      options: { ...base, [member]: value },
    } as unknown as StoragePluginOptions);
}

const optional = ['undefined'];
const timeout = {
  kind: 'number',
  control: 5_000,
  accept: optional,
  refuseAlso: ['negative'],
} as const;

const S3 = { bucket: 'b', accessKeyId: 'id', secretAccessKey: 'key' };
const s3 = (member: string) => arm('s3', S3, member);
optionCases<S3ProviderOptions>('S3ProviderOptions', {
  bucket: { kind: 'text', control: 'b', build: s3('bucket') },
  region: { kind: 'text', control: 'eu-west-1', build: s3('region'), accept: optional },
  // Each credential needs the other one.
  accessKeyId: { kind: 'text', control: 'id', build: s3('accessKeyId') },
  secretAccessKey: { kind: 'text', control: 'key', build: s3('secretAccessKey') },
  endpoint: { kind: 'text', control: 'https://s3.test', build: s3('endpoint'), accept: optional },
  requestTimeoutMs: { ...timeout, build: s3('requestTimeoutMs') },
  client: { kind: 'object', control: {}, build: s3('client'), accept: optional },
});

const gcs = (member: string) => arm('gcs', { bucket: 'b' }, member);
optionCases<GcsProviderOptions>('GcsProviderOptions', {
  bucket: { kind: 'text', control: 'b', build: gcs('bucket') },
  projectId: { kind: 'text', control: 'p', build: gcs('projectId'), accept: optional },
  endpoint: { kind: 'text', control: 'https://gcs.test', build: gcs('endpoint'), accept: optional },
  endpointAuth: { kind: 'boolean', control: false, build: gcs('endpointAuth'), accept: optional },
  requestTimeoutMs: { ...timeout, build: gcs('requestTimeoutMs') },
  client: { kind: 'object', control: {}, build: gcs('client'), accept: optional },
});

const azure = (member: string) => arm('azure', { containerName: 'c' }, member);
optionCases<AzureBlobProviderOptions>('AzureBlobProviderOptions', {
  containerName: { kind: 'text', control: 'c', build: azure('containerName') },
  connectionString: {
    kind: 'text',
    control: 'UseDevelopmentStorage=true',
    build: azure('connectionString'),
    accept: optional,
  },
  accountName: { kind: 'text', control: 'a', build: azure('accountName'), accept: optional },
  accountKey: { kind: 'text', control: 'k', build: azure('accountKey'), accept: optional },
  endpoint: { kind: 'text', control: 'https://a.test', build: azure('endpoint'), accept: optional },
  requestTimeoutMs: { ...timeout, build: azure('requestTimeoutMs') },
  client: { kind: 'object', control: {}, build: azure('client'), accept: optional },
});

optionCases<LocalStorageProviderOptions>('LocalStorageProviderOptions', {
  rootDir: { kind: 'text', control: '/data', build: arm('local', {}, 'rootDir'), accept: optional },
});

optionCases<{ provider: unknown; options: unknown; diagnostics: unknown }>('StoragePluginOptions', {
  provider: {
    kind: 'oneOf',
    control: 'memory',
    accept: optional,
    build: (provider) => StoragePlugin({ provider } as StoragePluginOptions),
  },
  options: {
    kind: 'object',
    control: { bucket: 'b' },
    refuseAlso: ['empty record'],
    named: 'storage-plugin',
    build: (options) => StoragePlugin({ provider: 's3', options } as StoragePluginOptions),
  },
  diagnostics: {
    kind: 'object',
    control: { enabled: true, alias: 'files' },
    accept: optional,
    refuseAlso: ['empty record', 'class instance', 'marked record'],
    build: (diagnostics) => StoragePlugin({ diagnostics } as StoragePluginOptions),
  },
});

const upload = (member: string) => (value: unknown) =>
  createUploadMiddleware({ [member]: value } as UploadMiddlewareOptions);
const count = {
  kind: 'number',
  accept: optional,
  refuseAlso: ['zero', 'negative', 'fraction'],
} as const;
optionCases<UploadMiddlewareOptions>('UploadMiddlewareOptions', {
  fieldname: { kind: 'text', control: 'avatar', accept: optional, build: upload('fieldname') },
  maxSize: { ...count, control: 2048, build: upload('maxSize') },
  maxFiles: { ...count, control: 3, build: upload('maxFiles') },
  allowedMimeTypes: {
    kind: 'textList',
    control: ['image/png'],
    accept: optional,
    build: upload('allowedMimeTypes'),
  },
  maxBodyBytes: {
    kind: 'number',
    control: 4096,
    accept: optional,
    refuseAlso: ['negative'],
    build: upload('maxBodyBytes'),
  },
});

describe('storage options that depend on each other', () => {
  it.each(['accessKeyId', 'secretAccessKey'])(
    'refuses %s without the other credential',
    (given) => {
      const missing = given === 'accessKeyId' ? 'secretAccessKey' : 'accessKeyId';
      const options = { bucket: 'b', [given]: 'value' };
      expect(() => StoragePlugin({ provider: 's3', options })).toThrow(missing);
    },
  );

  it('b2 needs a region, an endpoint or a client', () => {
    expect(() => StoragePlugin({ provider: 'b2', options: { bucket: 'b' } })).toThrow(
      /'b2' provider needs options\.region .* or options\.endpoint/,
    );
    for (const given of [{ region: 'us-west-004' }, { endpoint: 'https://b2.test' }]) {
      expect(() =>
        StoragePlugin({ provider: 'b2', options: { bucket: 'b', ...given } }),
      ).not.toThrow();
    }
  });

  it('createProvider checks its options the same way', () => {
    const { runtime } = createFakeContext().ctx;
    const config = { provider: 's3', options: { bucket: '' } } as const;
    const message = messageOf(() => StoragePlugin(config));
    expect(message).toContain('bucket');
    expect(messageOf(() => createProvider(config, runtime))).toBe(message);
  });

  it('LocalStorageProvider refuses a platform reader that is not a function', () => {
    const platform = 'deno' as unknown as () => string;
    expect(() => new LocalStorageProvider(undefined, {}, platform)).toThrow('platform');
  });
});

describe('signed read expiry', () => {
  const provider = new MemoryProvider(() => 0);
  const service = new StorageService(provider);

  it.each([1, 60, 604_801])('accepts %s seconds', async (expiresIn) => {
    await provider.connect();
    await service.put('k', new Uint8Array([1]));
    expect(await service.getSignedUrl('k', { expiresIn })).toContain(`expires=${expiresIn}`);
  });

  it.each([0, -1, 1.5, NaN, Infinity, '60', null, undefined])('refuses %s', async (expiresIn) => {
    await expect(service.getSignedUrl('k', { expiresIn: expiresIn as number })).rejects.toThrow(
      new RangeError('expiresIn must be a whole number of at least 1 second'),
    );
  });

  it('signs with the value it checked', async () => {
    let reads = 0;
    const options = {
      get expiresIn(): number {
        return reads++ === 0 ? 60 : 1_000_000_000;
      },
    };
    expect(await service.getSignedUrl('k', options)).toContain('expires=60');
  });

  it('refuses a missing options object', async () => {
    await expect(service.getSignedUrl('k', undefined as never)).rejects.toThrow("'options'");
  });
});
