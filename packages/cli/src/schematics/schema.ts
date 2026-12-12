/** Standalone request/response shape schematic. @module */
import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';

/**
 * Whether a `--module` schema name would shadow the module's own shapes file.
 *
 * `src/modules/<m>/<m>.schemas.ts` already holds the module's shapes, so a
 * schema named `<m>` — or its singular/plural pair (`order`/`orders`,
 * `box`/`boxes`, `category`/`categories`) — would write a second file for one
 * concept. The plural forms are the three the module schematic itself uses.
 *
 * @param schema - The requested schema's kebab name
 * @param module - The target module's kebab name
 * @returns True when the names collide
 */
export function shadowsModuleShapes(schema: string, module: string): boolean {
  const plurals = (name: string): readonly string[] => [
    `${name}s`,
    `${name}es`,
    ...(name.endsWith('y') ? [`${name.slice(0, -1)}ies`] : []),
  ];
  return schema === module || plurals(module).includes(schema) || plurals(schema).includes(module);
}

/** Creates a new shape file without editing developer-owned schemas. */
export function generateSchema(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  const dir =
    options.targetModule === undefined
      ? 'src/shared/schemas'
      : `src/modules/${options.targetModule}`;
  return [
    {
      path: `${dir}/${names.kebab}.schemas.ts`,
      contents: `import { z } from 'zod';

/**
 * The ${names.kebab} shape. An empty strict object refuses every body with fields
 * until you add fields here.
 *
 * Functional: bind \`const body = validateBody(${names.pascal})\`, use \`body\` as route
 * middleware, and read \`body.value(ctx)\` in the handler.
 * Class-based: bind \`@ValidateBody(${names.pascal})\` on the handler.
 */
export const ${names.pascal} = z.strictObject({});
export type ${names.pascal} = z.infer<typeof ${names.pascal}>;
`,
    },
  ];
}
