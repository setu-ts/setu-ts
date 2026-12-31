/** Feature-module source bodies, shared with the REST showcase. @module */
import type { DerivedNames } from './registry.ts';
import { MODULE_TEXT_MAX_LENGTH } from '../constants.ts';
import type { Field } from '../utils/fields.ts';
import { recordNames } from '../utils/singular.ts';
import { routeRegistrarSymbol } from '../seams/http.ts';
import { renderImport, renderSeamImports } from '../seams/seam-spec.ts';
import { renderMethodSignature } from '../utils/render-declaration.ts';
import { templateIdentifiers } from '../utils/template-identifiers.ts';

function schemaImport(names: DerivedNames, symbols: readonly string[], typeOnly = false): string {
  return renderImport(symbols, `./${names.kebab}.schemas.ts`, typeOnly);
}

function cleanSource(source: string): string {
  return source
    .replace(/^[ \t]+\n/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimStart();
}

/**
 * The Zod rule one `--fields` entry renders to.
 *
 * An optional field is `.nullish()`: the response schema extends the create body, and a store
 * answers an unset field either by leaving the key out or, as SQL does, with `null`. In a request
 * `null` stores an unset field, so a PATCH can clear it.
 */
function zodField(field: Field): string {
  const base =
    field.type === 'string'
      ? `z.string().min(1).max(${MODULE_TEXT_MAX_LENGTH})`
      : field.type === 'number'
        ? 'z.number()'
        : 'z.boolean()';
  return `${field.name}: ${base}${field.optional ? '.nullish()' : ''}`;
}

/** The schema names a module exports: one record's, and the list's. */
function schemaNames(names: DerivedNames): {
  readonly create: string;
  readonly update: string;
  readonly query: string;
  readonly params: string;
  readonly record: string;
  readonly list: string;
} {
  const one = recordNames(names).pascal;
  return {
    create: `Create${one}Body`,
    update: `Update${one}Body`,
    query: `List${names.pascal}Query`,
    params: `${one}Params`,
    record: `${one}Response`,
    list: `${one}ListResponse`,
  };
}

/** Request and response shapes emitted only with validation installed. */
export function moduleSchemas(names: DerivedNames, fields?: readonly Field[]): string {
  const one = recordNames(names).pascal;
  const schema = schemaNames(names);
  const createFields =
    fields === undefined
      ? `name: z.string().min(1).max(${MODULE_TEXT_MAX_LENGTH})`
      : fields.map(zodField).join(', ');
  return cleanSource(`import { z } from 'zod';

// Each \`id\` names the type in the OpenAPI document and in the generated client,
// so the name stays when another route returns the same record.

/** Input for a new ${recordNames(names).kebab}. */
export const ${schema.create} = z.object({ ${createFields} }).meta({ id: 'Create${one}' });
export type ${schema.create} = z.infer<typeof ${schema.create}>;
export const ${schema.update} = ${schema.create}.partial().meta({ id: 'Update${one}' });
export type ${schema.update} = z.infer<typeof ${schema.update}>;
export const ${schema.query} = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ${schema.query} = z.infer<typeof ${schema.query}>;
export const ${schema.params} = z.object({ id: z.string().min(1).max(128) });
export type ${schema.params} = z.infer<typeof ${schema.params}>;
export const ${schema.record} = ${schema.create}.extend({ id: z.string() }).meta({ id: '${one}' });
export type ${schema.record} = z.infer<typeof ${schema.record}>;
/** One page of records; \`total\` counts every stored record. */
export const ${schema.list} = z
  .object({ items: z.array(${schema.record}), total: z.number().int() })
  .meta({ id: '${one}List' });
export type ${schema.list} = z.infer<typeof ${schema.list}>;
`);
}

/** In-memory CRUD service; replace the store with a repository. */
export function moduleService(
  names: DerivedNames,
  validation: boolean,
  classBased = false,
): string {
  const one = recordNames(names).pascal;
  const schema = schemaNames(names);
  const record = validation ? schema.record : 'Record<string, unknown>';
  const create = validation ? schema.create : 'Record<string, unknown>';
  const update = validation ? schema.update : 'Record<string, unknown>';
  const query = validation ? schema.query : '{ readonly limit?: number; readonly offset?: number }';
  const list = validation ? schema.list : '{ items: Record<string, unknown>[]; total: number }';
  const records = classBased ? 'this.records' : 'records';
  const method = (name: string, subject = one): string =>
    classBased ? name : `export function ${name}${subject}`;
  const pad = classBased ? '  ' : '';
  // Measured at the indent actually emitted: a top-level function has none.
  const signature = (name: string, params: readonly string[], result: string): string =>
    renderMethodSignature(name, params, `Promise<${result}>`, pad);
  const queryParameter = `query: ${query}${validation ? '' : ' = {}'}`;
  return cleanSource(`${validation ? `${schemaImport(names, [schema.create, schema.update, schema.query, schema.list, schema.record], true)}\n` : ''}${classBased ? "import { Injectable } from '@setu-ts/decorator-plugin';\n" : ''}
/**
 * Sample storage: replace it with a repository before deploying.
 *
 * This \`Map\` lives in the memory of one process (on Cloudflare Workers, one
 * isolate: other isolates do not see it), with no size limit, and the generated
 * routes that write to it are public — anyone who can reach the application can
 * fill it. Add authentication to the routes and a real store before the module
 * serves real traffic.
 *
 * ${classBased ? 'Every method returns a promise, so moving to a database changes only this file.' : 'Every function returns a promise, so the routes stay the same when you move to a\n * database. A repository of the database plugin comes from `ctx.services`: pass\n * that in from the controller.'}
 */
${classBased ? `@Injectable({ token: '${names.kebab}-service' })\nexport class ${names.pascal}Service {\n  private readonly` : 'const'} records = new Map<string, ${record}>();

${pad}/** Lists one page of records; \`total\` counts all of them. */
${signature(method('list', names.pascal), [queryParameter], list)}
${pad}  const offset = query.offset${validation ? '' : ' ?? 0'};
${pad}  const items = [...${records}.values()].slice(offset, offset + ${validation ? 'query.limit' : '(query.limit ?? 20)'});
${pad}  return Promise.resolve({ items, total: ${records}.size });
${pad}}

${pad}/** Reads one record. */
${signature(method('get'), ['id: string'], `${record} | undefined`)}
${pad}  return Promise.resolve(${records}.get(id));
${pad}}

${pad}/** Creates a record. */
${signature(method('create'), [`body: ${create}`], record)}
${pad}  const record = { ...body, id: crypto.randomUUID() };
${pad}  ${records}.set(record.id, record);
${pad}  return Promise.resolve(record);
${pad}}

${pad}/** Updates an existing record. */
${signature(method('update'), ['id: string', `body: ${update}`], `${record} | undefined`)}
${pad}  const current = ${records}.get(id);
${pad}  if (current === undefined) return Promise.resolve(undefined);
${pad}  const record = ${validation ? 'Object.assign({}, current, body, { id })' : '{ ...current, ...body, id }'};
${pad}  ${records}.set(id, record);
${pad}  return Promise.resolve(record);
${pad}}

${pad}/** Deletes a record; false when it does not exist. */
${signature(method('delete'), ['id: string'], 'boolean')}
${pad}  return Promise.resolve(${records}.delete(id));
${pad}}
${classBased ? '}\n' : ''}`);
}

/**
 * The helper a controller reads \`?limit=\` and \`?offset=\` with when no validation plugin does.
 */
const PAGE_NUMBER = `
/** Reads a whole number from the query: the fallback below \`min\`, at most \`max\`. */
function pageNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  const read = Number(value === undefined || value === '' ? Number.NaN : value);
  return Number.isSafeInteger(read) && read >= min ? Math.min(read, max) : fallback;
}
`;

/** The unvalidated list argument, laid out as both formatters keep it. */
function pageArgument(pad: string): string {
  return `{
${pad}  limit: pageNumber(ctx.query['limit'], 20, 1, 100),
${pad}  offset: pageNumber(ctx.query['offset'], 0, 0, Number.MAX_SAFE_INTEGER),
${pad}}`;
}

/**
 * The statement a generated handler runs when a record is missing.
 *
 * With `@setu-ts/exceptions` installed the handler throws `notFound(...)`, so
 * the application's `errorHandler` answers in its configured format (RFC 9457
 * in every REST-based template). Without it a thrown error would reach the
 * kernel as an unhandled 500, so the handler answers the kernel's own default
 * error shape, `{ error, detail }`, directly.
 */
function notFoundStatement(record: string, exceptions: boolean): string {
  // A fixed detail: the caller-supplied id reached the Problem Details body and
  // the warn log, so a hostile value was rendered back to its sender. The
  // request logger already records the path.
  const detail = `'${record} not found.'`;
  return exceptions
    ? `throw notFound(${detail});`
    : `return ctx.response.status(404).json({ error: 'Not Found', detail: ${detail} });`;
}

/** Functional CRUD routes with sibling service and schema imports. */
export function moduleRoutes(
  names: DerivedNames,
  validation: boolean,
  exceptions: boolean,
): string {
  const one = recordNames(names).pascal;
  const schema = schemaNames(names);
  const schemas = Object.values(schema);
  const call = {
    list: `list${names.pascal}`,
    get: `get${one}`,
    create: `create${one}`,
    update: `update${one}`,
    delete: `delete${one}`,
  };
  const functions = Object.values(call);
  // A module named `body` exports `createBody`, the template's own constant.
  const own = templateIdentifiers([...functions, ...schemas]);
  const createBody = own.local('createBody', 'createBodySchema');
  const updateBody = own.local('updateBody', 'updateBodySchema');
  const listQuery = own.local('listQuery', 'listQuerySchema');
  const options = (validator: string, response: string, status = 200): string =>
    validation
      ? `middleware: [${validator}],\n      schema: { response: { ${status}: ${response} } },`
      : '';
  // Laid out over several lines, which both formatters keep whatever the name's length.
  const optionsWithNotFound = (validators: string, success: string): string =>
    validation
      ? `middleware: [${validators}],
      schema: {
        response: {
          ${success},
          404: { description: '${one} not found.' },
        },
      },`
      : '';
  const id = validation ? 'params.value(ctx).id' : "ctx.params['id'] ?? ''";
  const body = (validator: string): string =>
    validation ? `${validator}.value(ctx)` : 'await ctx.request.json<Record<string, unknown>>()';
  return cleanSource(`import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
${exceptions ? "import { notFound } from '@setu-ts/exceptions';\n" : ''}${validation ? `import { validateBody, validateParams, validateQuery } from '@setu-ts/validation-plugin';\n${schemaImport(names, schemas)}\n` : ''}
${renderSeamImports(
  [names.kebab],
  () => functions,
  (name) => `./${name}.service.ts`,
)}

${validation ? `const ${createBody} = validateBody(${schema.create});\nconst ${updateBody} = validateBody(${schema.update});\nconst ${listQuery} = validateQuery(${schema.query});\nconst params = validateParams(${schema.params});\n` : PAGE_NUMBER}
/** Registers the ${names.kebab} feature routes. */
export function ${routeRegistrarSymbol(names)}(router: IRouterApi, services?: IServiceRegistry): void {
  void services;
  router.group('/${names.kebab}', (routes) => {
    routes.get('/', {
      ${options(listQuery, schema.list)}
      handler: async (ctx) => {
        const page = await ${call.list}(${validation ? `${listQuery}.value(ctx)` : pageArgument('        ')});
        return ctx.response.json(page);
      },
    });
    routes.get('/:id', {
      ${optionsWithNotFound('params', `200: ${schema.record}`)}
      handler: async (ctx) => {
        const id = ${id};
        const record = await ${call.get}(id);
        if (record === undefined) ${notFoundStatement(one, exceptions)}
        return ctx.response.json(record);
      },
    });
    routes.post('/', {
      ${options(createBody, schema.record, 201)}
      handler: async (ctx) => {
        const body = ${body(createBody)};
        return ctx.response.status(201).json(await ${call.create}(body));
      },
    });
    routes.patch('/:id', {
      ${optionsWithNotFound(`params, ${updateBody}`, `200: ${schema.record}`)}
      handler: async (ctx) => {
        const id = ${id};
        const body = ${body(updateBody)};
        const record = await ${call.update}(id, body);
        if (record === undefined) ${notFoundStatement(one, exceptions)}
        return ctx.response.json(record);
      },
    });
    routes.delete('/:id', {
      ${optionsWithNotFound('params', `204: { description: '${one} deleted.' }`)}
      handler: async (ctx) => {
        const id = ${id};
        const deleted = await ${call.delete}(id);
        if (!deleted) ${notFoundStatement(one, exceptions)}
        return ctx.response.status(204).send();
      },
    });
  });
}
`);
}

/** Decorated CRUD controller reading the same schema-backed values. */
export function moduleController(
  names: DerivedNames,
  validation: boolean,
  exceptions: boolean,
): string {
  const p = names.pascal;
  const one = recordNames(names).pascal;
  const schema = schemaNames(names);
  const schemas = Object.values(schema);
  // A module named `api` exports `ApiResponse`, and one named `validate`
  // exports `ValidateParams`: both are decorators this file imports.
  const own = templateIdentifiers(validation ? schemas : []);
  const responseDecorator = own.local('ApiResponse', 'apiResponse');
  const paramsDecorator = own.local('ValidateParams', 'validateParams');
  const create = validation ? schema.create : 'Record<string, unknown>';
  const update = validation ? schema.update : 'Record<string, unknown>';
  const missing = `@${responseDecorator}({ status: 404, description: '${one} not found.' })`;
  return cleanSource(`${renderSeamImports(
    [names.kebab],
    () => [
      'Body',
      'Controller',
      'Ctx',
      'Delete',
      'Get',
      'Inject',
      'Params',
      'Patch',
      'Param',
      'Post',
      ...(validation
        ? [
            own.specifier('ApiResponse', 'apiResponse'),
            'Query',
            'ValidateBody',
            'ValidateQuery',
            own.specifier('ValidateParams', 'validateParams'),
          ]
        : []),
    ],
    () => '@setu-ts/decorator-plugin',
  )}
${exceptions ? "import { notFound } from '@setu-ts/exceptions';\n" : ''}import type { IRequestContext } from '@setu-ts/common';
import type { ${p}Service } from './${names.kebab}.service.ts';
${validation ? schemaImport(names, schemas) : PAGE_NUMBER}

/** HTTP controller for the ${names.kebab} feature. */
@Controller('/${names.kebab}')
@Inject('${names.kebab}-service')
export class ${p}Controller {
  constructor(private readonly service: ${p}Service) {}

  @Get('/')
  ${
    validation
      ? `@ValidateQuery(${schema.query})\n  @${responseDecorator}({ status: 200, schema: ${schema.list} })\n  @Params(Query<${schema.query}>())\n  list(query: ${schema.query}): Promise<${schema.list}> {\n    return this.service.list(query);\n  }`
      : `@Params(Ctx())\n  list(ctx: IRequestContext): Promise<unknown> {\n    return this.service.list(${pageArgument('    ')});\n  }`
  }

  @Get('/:id')
  ${validation ? `@${paramsDecorator}(${schema.params})\n  @${responseDecorator}({ status: 200, schema: ${schema.record} })\n  ${missing}` : ''}
  @Params(Param('id'), Ctx())
  async get(id: string, ctx: IRequestContext): Promise<unknown> {
    const record = await this.service.get(id);
    if (record === undefined) ${notFoundStatement(one, exceptions)}
    return ctx.response.json(record);
  }

  @Post('/')
  ${validation ? `@ValidateBody(${schema.create})\n  @${responseDecorator}({ status: 201, schema: ${schema.record} })` : ''}
  @Params(Body<${create}>(), Ctx())
  async create(body: ${create}, ctx: IRequestContext): Promise<unknown> {
    return ctx.response.status(201).json(await this.service.create(body));
  }

  @Patch('/:id')
  ${validation ? `@${paramsDecorator}(${schema.params})\n  @ValidateBody(${schema.update})\n  @${responseDecorator}({ status: 200, schema: ${schema.record} })\n  ${missing}` : ''}
  @Params(Param('id'), Body<${update}>(), Ctx())
  async update(id: string, body: ${update}, ctx: IRequestContext): Promise<unknown> {
    const record = await this.service.update(id, body);
    if (record === undefined) ${notFoundStatement(one, exceptions)}
    return ctx.response.json(record);
  }

  @Delete('/:id')
  ${validation ? `@${paramsDecorator}(${schema.params})\n  @${responseDecorator}({ status: 204, description: '${one} deleted.' })\n  ${missing}` : ''}
  @Params(Param('id'), Ctx())
  async delete(id: string, ctx: IRequestContext): Promise<unknown> {
    const deleted = await this.service.delete(id);
    if (!deleted) ${notFoundStatement(one, exceptions)}
    return ctx.response.status(204).send();
  }
}
`);
}
