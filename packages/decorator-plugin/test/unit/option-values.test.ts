/**
 * The plugin's options and the decorators' arguments, read through the shared
 * checks where they are given.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createCapabilityToken } from '@setu-ts/common';

import {
  ApiOperation,
  ApiResponse,
  ApiTags,
  Cacheable,
  CacheEvict,
  Cookie,
  Custom,
  DecoratorPlugin,
  Get,
  GrpcMethod,
  GrpcService,
  Header,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Optional,
  Param,
  Permissions,
  Query,
  Render,
  ResponseHeader,
  Roles,
  RouteName,
  Transactional,
  ValidateBody,
  ValidateParams,
  ValidateQuery,
} from '../../src/index.ts';
import type {
  ApiOperationConfig,
  ApiResponseConfig,
  DecoratorPluginOptions,
  InjectableOptions,
  ModuleOptions,
  TransactionalOptions,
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

class Example {}

const plugin = (member: keyof DecoratorPluginOptions) => (value: unknown) =>
  DecoratorPlugin({ [member]: value });
const flag = (member: 'autoDiscover' | 'enforceSchemas' | 'enforceRoles'): Checked => ({
  kind: 'boolean',
  control: false,
  accept: ['undefined'],
  build: plugin(member),
});
const classes = (
  member: 'controllers' | 'services' | 'ingress' | 'modules' | 'policies',
): Checked => ({
  kind: 'functionList',
  control: [Example],
  accept: ['undefined'],
  build: plugin(member),
});

optionCases<DecoratorPluginOptions>('DecoratorPluginOptions', {
  autoDiscover: flag('autoDiscover'),
  enforceSchemas: flag('enforceSchemas'),
  enforceRoles: flag('enforceRoles'),
  controllersPath: {
    kind: 'text',
    control: './src/controllers',
    accept: ['undefined'],
    build: plugin('controllersPath'),
  },
  controllers: classes('controllers'),
  services: classes('services'),
  ingress: classes('ingress'),
  modules: classes('modules'),
  policies: classes('policies'),
});

optionCases<InjectableOptions>('InjectableOptions', {
  scope: {
    kind: 'oneOf',
    control: 'transient',
    accept: ['undefined'],
    build: (value) => Injectable({ scope: value } as InjectableOptions),
  },
  token: {
    kind: 'text',
    control: 'orders',
    accept: ['undefined'],
    build: (value) => Injectable({ token: value } as InjectableOptions),
  },
});

const moduleOf = (member: keyof ModuleOptions) => (value: unknown) => Module({ [member]: value });

optionCases<ModuleOptions>('ModuleOptions', {
  controllers: {
    kind: 'functionList',
    control: [Example],
    accept: ['undefined'],
    build: moduleOf('controllers'),
  },
  providers: {
    kind: 'functionList',
    control: [
      Example,
      { provide: 'clock', useFactory: () => 1 },
      { provide: createCapabilityToken('example.clock'), useFactory: () => 1 },
    ],
    accept: ['undefined'],
    build: moduleOf('providers'),
  },
  imports: {
    kind: 'functionList',
    control: [Example],
    accept: ['undefined'],
    build: moduleOf('imports'),
  },
});

optionCases<TransactionalOptions>('TransactionalOptions', {
  database: {
    kind: 'text',
    control: 'reporting',
    accept: ['undefined'],
    build: (value) => Transactional({ database: value } as TransactionalOptions),
  },
  isolation: {
    kind: 'oneOf',
    control: 'serializable',
    accept: ['undefined'],
    build: (value) => Transactional({ isolation: value } as TransactionalOptions),
  },
});

const operation = (member: keyof ApiOperationConfig) => (value: unknown) =>
  ApiOperation({ [member]: value });

optionCases<ApiOperationConfig>('ApiOperationConfig', {
  operationId: {
    kind: 'text',
    control: 'listUsers',
    // Any text is taken here; the OpenAPI plugin refuses a blank id with its route.
    accept: ['undefined', 'empty text', 'blank text', 'text with trailing format character'],
    build: operation('operationId'),
  },
  summary: { skip: 'free text for the document' },
  description: { skip: 'free text for the document' },
  deprecated: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: operation('deprecated'),
  },
  excludeFromDocument: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: operation('excludeFromDocument'),
  },
  tags: { kind: 'textList', control: ['users'], accept: ['undefined'], build: operation('tags') },
});

const response = (member: keyof ApiResponseConfig) => (value: unknown) =>
  ApiResponse({ status: 200, [member]: value });

optionCases<ApiResponseConfig>('ApiResponseConfig', {
  status: {
    kind: 'number',
    control: 201,
    refuseAlso: ['zero', 'one', 'negative', 'fraction'],
    build: response('status'),
  },
  description: { skip: 'free text for the document' },
  schema: { skip: 'any schema a validator plugin reads' },
  headers: { kind: 'object', control: {}, accept: ['undefined'], build: response('headers') },
  content: { kind: 'object', control: {}, accept: ['undefined'], build: response('content') },
});

const key = () => 'k';

/** The arguments of each decorator that takes them one by one. */
optionCases<Record<string, unknown>>('Decorator arguments', {
  RouteName: {
    kind: 'text',
    named: 'name',
    control: 'users.list',
    build: (v) => RouteName(v as string),
  },
  Param: { kind: 'text', named: 'name', control: 'id', build: (v) => Param(v as string) },
  Header: { kind: 'text', named: 'name', control: 'x-id', build: (v) => Header(v as string) },
  Cookie: { kind: 'text', named: 'name', control: 'sid', build: (v) => Cookie(v as string) },
  Custom: { kind: 'text', named: 'name', control: 'mine', build: (v) => Custom(v as string) },
  Query: {
    kind: 'text',
    named: 'name',
    control: 'page',
    accept: ['undefined'],
    build: (v) => Query(v as string),
  },
  path: {
    kind: 'text',
    control: '/:id',
    accept: ['undefined', 'empty text'],
    build: (v) => Get(v as string),
  },
  Roles: {
    kind: 'text',
    named: '@Roles',
    control: 'admin',
    accept: ['text with trailing format character'],
    build: (v) => Roles(v as string),
  },
  Permissions: {
    kind: 'text',
    named: '@Permissions',
    control: 'orders:read',
    accept: ['text with trailing format character'],
    build: (v) => Permissions(v as string),
  },
  ApiTags: { kind: 'text', named: 'tags', control: 'users', build: (v) => ApiTags(v as string) },
  Optional: { kind: 'text', named: 'token', control: 'cache', build: (v) => Optional(v as string) },
  Inject: { kind: 'text', named: 'tokens[0]', control: 'cache', build: (v) => Inject(v as string) },
  optional: {
    kind: 'boolean',
    control: true,
    build: (v) => Inject({ token: 'cache', optional: v } as never),
  },
  GrpcMethod: {
    kind: 'text',
    named: 'localName',
    control: 'sayHello',
    accept: ['undefined'],
    build: (v) => GrpcMethod(v as string),
  },
  GrpcService: {
    kind: 'object',
    named: 'definition',
    control: { typeName: 'a.B' },
    build: (v) => GrpcService(v as never),
  },
  Render: {
    kind: 'func',
    named: 'component',
    control: () => null,
    build: (v) => Render(v as never),
  },
  forms: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: (v) => ValidateBody({}, { forms: v } as never),
  },
  Cacheable: {
    kind: 'text',
    named: 'cache',
    control: 'redis',
    accept: ['undefined'],
    build: (v) => Cacheable({ key, cache: v } as never),
  },
  CacheEvict: {
    kind: 'text',
    named: 'cache',
    control: 'redis',
    accept: ['undefined'],
    build: (v) => CacheEvict({ key, cache: v } as never),
  },
  allEntries: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: (v) => CacheEvict({ allEntries: v, ...(v === true ? {} : { key }) } as never),
  },
});

describe('arguments the tables cannot state', () => {
  it.each(refusedValues('object', ['undefined']))('refuses $label as options', (entry) => {
    expect(() => DecoratorPlugin(make(entry) as never)).toThrow("'options'");
    expect(() => Injectable(make(entry) as never)).toThrow("'options'");
    expect(() => ValidateBody({}, make(entry) as never)).toThrow("'options'");
    expect(() => Module(make(entry) as never)).toThrow("'options'");
    expect(() => Cacheable(make(entry) as never)).toThrow("'options'");
    expect(() => CacheEvict(make(entry) as never)).toThrow("'options'");
    expect(() => Transactional(make(entry) as never)).toThrow("'options'");
    expect(() => ApiOperation(make(entry) as never)).toThrow("'config'");
    expect(() => ApiResponse(make(entry) as never)).toThrow("'config'");
  });

  it.each([undefined, null])('refuses the schema %j', (schema) => {
    expect(() => ValidateBody(schema)).toThrow('@ValidateBody() requires a schema');
    expect(() => ValidateQuery(schema)).toThrow('@ValidateQuery() requires a schema');
    expect(() => ValidateParams(schema)).toThrow('@ValidateParams() requires a schema');
  });

  it('names a wrong entry among several names', () => {
    expect(() => Roles('admin', ' ')).toThrow('@Roles() needs non-empty role names');
    expect(() => Roles()).toThrow('@Roles() requires at least one role');
    expect(() => Roles(' lead ')).not.toThrow();
  });

  it('refuses a missing status and a response header value that is not text', () => {
    expect(() => HttpCode(undefined as never)).toThrow("'status'");
    for (const value of [undefined, null, 1, ['a']]) {
      expect(() => ResponseHeader('x-id', value as never)).toThrow("'value'");
    }
    expect(() => ResponseHeader('x-id', '')).not.toThrow();
  });

  it('refuses a module factory entry without its token or factory', () => {
    const module = (provider: unknown) => () => Module({ providers: [provider] as never });
    expect(module({ useFactory: () => 1 })).toThrow('providers[0].provide');
    expect(module({ provide: 'a' })).toThrow('providers[0].useFactory');
    expect(module({ provide: null, useFactory: () => 1 })).toThrow('providers[0].provide');
  });
});

it('refuses a function that cannot be constructed, and accepts a bound class', () => {
  const arrow = () => ({});
  for (const build of [plugin('controllers'), moduleOf('controllers')]) {
    expect(() => build([Example, arrow])).toThrow(/controllers\[1\]' must be a class/);
    expect(() => build([Example.bind(null)])).not.toThrow();
  }
});
