/**
 * The document options, read through the shared checks by the plugin, the
 * service, the generator and the page builder.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { CAPABILITIES } from '@setu-ts/common';
import type { IApplication, ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { OpenApiGenerator, OpenApiPlugin, OpenApiService, swaggerUiHtml } from '../../src/index.ts';
import type {
  OpenApiDocumentDefinition,
  OpenApiGeneratorOptions,
  OpenApiPluginOptions,
  OpenApiServiceOptions,
  SwaggerOptions,
  SwaggerUiOptions,
} from '../../src/index.ts';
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

const app = { router: { listRoutes: () => [] } } as unknown as IApplication;
const schemes = { bearer: { type: 'http', scheme: 'bearer' } };
const anyText = [
  'undefined',
  'empty text',
  'blank text',
  'text with trailing format character',
] as const;

/** Builds the plugin, the service and the generator, which must all agree. */
function everywhere(member: keyof OpenApiGeneratorOptions) {
  return (value: unknown): void => {
    const options = { securitySchemes: schemes, [member]: value } as OpenApiGeneratorOptions;
    const messages = [
      messageOf(() => OpenApiPlugin(options)),
      messageOf(() => new OpenApiService({ ...options, app })),
      messageOf(() => new OpenApiGenerator(options)),
    ];
    expect(new Set(messages).size).toBe(1);
    if (messages[0] !== undefined) throw new Error(messages[0]);
  };
}

const text = (member: keyof OpenApiGeneratorOptions, control: string): Checked => ({
  kind: 'text',
  control,
  accept: anyText,
  build: everywhere(member),
});
const flag = (member: keyof OpenApiGeneratorOptions): Checked => ({
  kind: 'boolean',
  control: false,
  accept: ['undefined'],
  build: everywhere(member),
});

/** Objects that lack the member the option requires. */
const incomplete = ['empty record', 'class instance', 'marked invalid key', 'marked record'];

optionCases<OpenApiGeneratorOptions>('OpenApiGeneratorOptions', {
  title: text('title', 'Shop'),
  version: text('version', '2.0.0'),
  description: text('description', 'First line\nSecond line\n'),
  contact: {
    kind: 'object',
    control: { name: 'Team', url: 'https://example.test', email: 'team@example.test' },
    accept: ['undefined'],
    build: everywhere('contact'),
  },
  license: {
    kind: 'object',
    control: { name: 'MIT', identifier: 'MIT' },
    accept: ['undefined'],
    refuseAlso: incomplete,
    build: everywhere('license'),
  },
  termsOfService: text('termsOfService', 'https://example.test/terms'),
  externalDocs: {
    kind: 'object',
    control: { url: 'https://example.test/docs' },
    accept: ['undefined'],
    refuseAlso: incomplete,
    build: everywhere('externalDocs'),
  },
  tags: {
    kind: 'functionList',
    control: [{ name: 'users', description: 'People', externalDocs: { url: '/users' } }],
    accept: ['undefined'],
    build: everywhere('tags'),
  },
  servers: {
    kind: 'functionList',
    control: [{ url: '/api', description: 'Live' }],
    accept: ['undefined'],
    build: everywhere('servers'),
  },
  securitySchemes: {
    kind: 'object',
    control: schemes,
    accept: ['undefined'],
    build: everywhere('securitySchemes'),
  },
  security: {
    kind: 'functionList',
    control: [{ bearer: ['read'] }, {}],
    accept: ['undefined'],
    build: everywhere('security'),
  },
  deriveSecurity: {
    kind: 'object',
    control: { scheme: 'bearer' },
    accept: ['undefined'],
    refuseAlso: incomplete,
    build: everywhere('deriveSecurity'),
  },
  exclude: {
    kind: 'textList',
    control: ['/internal'],
    accept: ['undefined'],
    build: everywhere('exclude'),
  },
  excludeOwners: {
    kind: 'textList',
    control: ['my-plugin'],
    accept: ['undefined'],
    build: everywhere('excludeOwners'),
  },
  deriveRequestSchemas: flag('deriveRequestSchemas'),
  deriveResponseStatus: flag('deriveResponseStatus'),
  deriveErrorResponses: flag('deriveErrorResponses'),
  errorSchema: { skip: 'refused with its own error; see document-metadata.test.ts' },
  onWarning: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    build: everywhere('onWarning'),
  },
});

type PluginOnly = Omit<OpenApiPluginOptions, keyof OpenApiGeneratorOptions>;

const plugin = (member: keyof PluginOnly) => (value: unknown) =>
  OpenApiPlugin({ [member]: value } as OpenApiPluginOptions);

optionCases<PluginOnly>('OpenApiPluginOptions', {
  swagger: {
    kind: 'object',
    control: { assets: 'cdn' },
    accept: ['undefined', 'true', 'false'],
    build: plugin('swagger'),
  },
  endpoint: { kind: 'path', control: '/docs/', accept: ['undefined'], build: plugin('endpoint') },
  specEndpoint: {
    kind: 'path',
    control: '/spec.json',
    accept: ['undefined'],
    build: plugin('specEndpoint'),
  },
  documents: {
    kind: 'object',
    control: { v1: { prefixes: ['/v1', /^\/shared/] } },
    accept: ['undefined'],
    build: plugin('documents'),
  },
});

optionCases<SwaggerOptions>('SwaggerOptions', {
  assets: { skip: 'covered by swagger-assets.test.ts' },
  primary: {
    kind: 'text',
    named: 'swagger.primary',
    control: 'default',
    accept: ['undefined'],
    // An unknown name is refused, and that message names the name.
    build: (value) => OpenApiPlugin({ swagger: { primary: value } as SwaggerOptions }),
  },
  persistAuthorization: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: (value) => OpenApiPlugin({ swagger: { persistAuthorization: value } as SwaggerOptions }),
  },
});

const definition = (member: keyof OpenApiDocumentDefinition) => (value: unknown) =>
  OpenApiPlugin({
    securitySchemes: schemes,
    documents: {
      v1: { prefixes: ['/v1'], [member]: value } as unknown as OpenApiDocumentDefinition,
    },
  });
const documentText = (member: keyof OpenApiDocumentDefinition): Checked => ({
  kind: 'text',
  control: 'words',
  accept: anyText,
  build: definition(member),
});

optionCases<OpenApiDocumentDefinition>('OpenApiDocumentDefinition', {
  prefixes: { kind: 'pathPatterns', control: ['/v1'], build: definition('prefixes') },
  endpoint: {
    kind: 'path',
    control: '/v1.json',
    accept: ['undefined'],
    build: definition('endpoint'),
  },
  title: documentText('title'),
  version: documentText('version'),
  apiVersion: {
    kind: 'text',
    control: '1',
    accept: ['undefined'],
    build: definition('apiVersion'),
  },
  description: documentText('description'),
  servers: {
    kind: 'functionList',
    control: [{ url: '/v1' }],
    accept: ['undefined'],
    build: definition('servers'),
  },
  securitySchemes: {
    kind: 'object',
    control: schemes,
    accept: ['undefined'],
    build: definition('securitySchemes'),
  },
  security: {
    kind: 'functionList',
    control: [{ bearer: [] }],
    accept: ['undefined'],
    build: definition('security'),
  },
  deriveSecurity: {
    kind: 'object',
    control: false,
    accept: ['undefined', 'false'],
    refuseAlso: incomplete,
    build: definition('deriveSecurity'),
  },
});

type ServiceOnly = Omit<OpenApiServiceOptions, keyof OpenApiGeneratorOptions | 'documents'>;

const service = (member: keyof ServiceOnly) => (value: unknown) =>
  new OpenApiService({ app, [member]: value } as OpenApiServiceOptions);

optionCases<ServiceOnly>('OpenApiServiceOptions', {
  app: { kind: 'object', control: app, build: service('app') },
  schemas: {
    kind: 'functionList',
    control: [{ name: 'User', schema: z.object({}) }],
    accept: ['undefined'],
    build: service('schemas'),
  },
});

const page = (member: keyof SwaggerUiOptions) => (value: unknown) =>
  swaggerUiHtml({ specUrl: '/openapi.json', [member]: value } as SwaggerUiOptions);
const pageText = (member: keyof SwaggerUiOptions): Checked => ({
  kind: 'text',
  control: 'words',
  accept: anyText,
  build: page(member),
});

optionCases<SwaggerUiOptions>('SwaggerUiOptions', {
  specUrl: {
    kind: 'text',
    control: '/openapi.json',
    accept: anyText.filter((label) => label !== 'undefined'),
    build: page('specUrl'),
  },
  title: pageText('title'),
  assets: { skip: 'covered by swagger-assets.test.ts' },
  endpoint: { kind: 'path', control: '/docs', accept: ['undefined'], build: page('endpoint') },
  csrfTokenUrl: pageText('csrfTokenUrl'),
  urls: {
    kind: 'functionList',
    control: [{ name: 'v1', url: '/v1.json' }],
    accept: ['undefined'],
    build: page('urls'),
  },
  primaryName: pageText('primaryName'),
  persistAuthorization: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: page('persistAuthorization'),
  },
  nonce: pageText('nonce'),
});

describe('objects and entries the tables cannot state', () => {
  it.each(refusedValues('object', ['undefined']))('refuses $label as options', (entry) => {
    expect(() => OpenApiPlugin(make(entry) as never)).toThrow("'options'");
    expect(() => new OpenApiService(make(entry) as never)).toThrow("'options'");
    expect(() => new OpenApiGenerator(make(entry) as never)).toThrow("'options'");
    if (typeof make(entry) !== 'string') {
      expect(() => swaggerUiHtml(make(entry) as never)).toThrow("'options'");
    }
  });

  it.each([
    [{ contact: { email: 5 } }, 'contact.email'],
    [{ license: { name: 'MIT', url: 5 } }, 'license.url'],
    [{ externalDocs: { url: '/d', description: 5 } }, 'externalDocs.description'],
    [{ tags: [{ name: 'a' }, { name: 5 }] }, 'tags[1].name'],
    [{ tags: [{ name: 'a', externalDocs: {} }] }, 'tags[0].externalDocs.url'],
    [{ servers: [{ url: '/' }, '/api'] }, 'servers[1]'],
    [{ servers: [{}] }, 'servers[0].url'],
    [{ securitySchemes: schemes, security: [{ bearer: 'read' }] }, 'security[0].bearer'],
    [
      { securitySchemes: schemes, deriveSecurity: { scheme: 'bearer', headerParameter: 'true' } },
      'deriveSecurity.headerParameter',
    ],
    [{ documents: { v1: null } }, 'documents.v1'],
    [{ documents: { v1: { prefixes: ['v1'] } } }, 'documents.v1.prefixes[0]'],
  ])('refuses %j', (options, named) => {
    expect(() => OpenApiPlugin(options as never)).toThrow(`'${named}'`);
  });
});

describe('a failing warning callback', () => {
  const failures: readonly (readonly [string, () => unknown])[] = [
    [
      'throws',
      () => {
        throw new Error('sink failed');
      },
    ],
    ['rejects', () => Promise.reject(new Error('sink failed'))],
  ];

  it.each(failures)('that %s does not stop the start and is logged once', async (_name, fail) => {
    const lines: string[] = [];
    let calls = 0;
    const logger: IPlugin = {
      name: 'log',
      version: '1.0.0',
      provides: [CAPABILITIES.LOGGER],
      register(ctx) {
        ctx.services.register(CAPABILITIES.LOGGER, {
          debug() {},
          info() {},
          error() {},
          warn: (message: string) => lines.push(message),
        } as unknown as ILogger);
      },
    };
    const application = createApplication({
      plugins: [
        RuntimePlugin(),
        logger,
        OpenApiPlugin({
          swagger: false,
          onWarning: () => {
            calls += 1;
            return fail() as void;
          },
          // Two documents that match no route give two different warnings.
          documents: { one: { prefixes: ['/one'] }, two: { prefixes: ['/two'] } },
        }),
      ],
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/openapi/one.json' });
      expect(response.statusCode).toBe(200);
      expect(calls).toBe(2);
      expect(lines.filter((line) => line.includes("'onWarning'"))).toHaveLength(1);
    } finally {
      await application.stop();
    }
  });

  it('does not stop a service or a generator used directly', () => {
    const onWarning = (): void => {
      throw new Error('sink failed');
    };
    const direct = new OpenApiService({ app, onWarning, documents: { v1: { prefixes: ['/v1'] } } });
    expect(direct.getDocument('v1')).toMatchObject({ paths: {} });
  });
});
