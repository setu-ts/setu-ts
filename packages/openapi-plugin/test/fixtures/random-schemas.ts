/** Seeded random schemas, so that a failing document can be made again from its seed. */
import { z } from 'zod-v4';
import type { ZodType } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';

/** A small seeded generator of numbers from 0 up to 1 (mulberry32). */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Routes over schemas that share children, carry ids, wrap or describe one
 * another and refer to themselves, used as responses, bodies and queries.
 *
 * @param seed - Chooses the document
 * @returns The routes
 */
export function randomRoutes(seed: number): RouteInfo[] {
  const random = generator(seed * 7919 + 13);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const pool: ZodType[] = [];
  const objects: z.ZodObject[] = [];
  let ids = 0;

  const named = (): { id: string } => {
    ids += 1;
    return { id: `Id${ids}` };
  };
  const leaf = (): ZodType =>
    pick<() => ZodType>([
      () => z.string(),
      () => z.uuid(),
      () => z.number(),
      () => z.enum(['a', 'b']),
      () => z.string().nullable(),
      () => z.string().default('x'),
      () => z.union([z.string(), z.number()]),
      () => z.boolean(),
    ])();
  /** A use of a schema: usually itself, sometimes a copy or a wrapper of it. */
  const use = (schema: ZodType): ZodType => {
    const chance = random();
    if (chance < 0.12) return schema.describe(`note ${Math.floor(random() * 3)}`);
    if (chance < 0.2) return schema.meta({ title: `Title ${Math.floor(random() * 3)}` });
    if (chance < 0.26) return schema.refine(() => true);
    if (chance < 0.36) return schema.optional();
    if (chance < 0.44) return schema.nullable();
    if (chance < 0.5) return schema.optional().describe('optional note');
    return schema;
  };
  const object = (depth: number): ZodType => {
    const shape: Record<string, ZodType> = {};
    const size = 1 + Math.floor(random() * 3);
    for (let index = 0; index < size; index++) shape[`p${index}`] = node(depth - 1);
    const recursion = random() < 0.35 ? pick(['array', 'optional', 'nullable', 'record']) : '';
    const self = (): ZodType => made;
    if (recursion !== '')
      Object.defineProperty(shape, 'me', {
        enumerable: true,
        get: () =>
          recursion === 'array'
            ? z.array(self())
            : recursion === 'record'
              ? z.record(z.string(), self())
              : recursion === 'optional'
                ? self().optional()
                : self().nullable(),
      });
    let made = random() < 0.6 ? z.strictObject(shape) : z.object(shape);
    if (recursion !== '' && random() < 0.6)
      made = made.meta(random() < 0.5 ? named() : { title: 'Tree' });
    objects.push(made);
    return made;
  };
  const node = (depth: number): ZodType => {
    if (pool.length > 0 && random() < 0.4) return use(pick(pool));
    const kind = depth <= 0 || random() < 0.25 ? 1 : random();
    let schema =
      kind === 1
        ? leaf()
        : kind < 0.6
          ? object(depth)
          : kind < 0.75
            ? z.array(node(depth - 1))
            : kind < 0.85
              ? z.record(z.string(), node(depth - 1))
              : kind < 0.95
                ? z.union([node(depth - 1), node(depth - 1)])
                : z.tuple([node(depth - 1), node(depth - 1)]);
    if (random() < 0.22) schema = schema.meta(named());
    pool.push(schema);
    return use(schema);
  };

  const roots = Array.from({ length: 1 + Math.floor(random() * 3) }, () => node(3));
  const site = (): ZodType =>
    random() < 0.75 ? pick(roots) : random() < 0.6 ? pick(pool) : z.strictObject({ w: pick(pool) });
  return Array.from({ length: 1 + Math.floor(random() * 4) }, (_, index): RouteInfo => ({
    method: 'POST',
    path: `/r${index}`,
    definition: {
      handler: (ctx) => ctx.response.send(),
      schema: {
        response: { 200: site(), ...(random() < 0.3 ? { 201: site() } : {}) },
        ...(random() < 0.55 ? { body: site() } : {}),
        ...(random() < 0.4 && objects.length > 0 ? { query: pick(objects) } : {}),
      },
    },
  }));
}
