/**
 * Policy schematic — a per-route or per-page middleware, ungated.
 *
 * A policy is ordinary kernel middleware, `(ctx, next)`, that the application
 * attaches where it is needed: to a React Router page through `pagePolicies`,
 * or to a kernel route through its `middleware` list. Unlike `setu g middleware`
 * it is never added to the global pipeline, so `src/policies/` is not a seam:
 * no barrel lists it and `setu check` does not ask for one.
 *
 * @module
 */

import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';

/**
 * Generates a per-route or per-page policy.
 *
 * @param names - Naming forms derived from the user's input
 * @param _options - Unused: a policy is runtime-agnostic
 * @returns One file at `src/policies/<kebab>.policy.ts`
 */
export function generatePolicy(
  names: DerivedNames,
  _options: SchematicOptions,
): readonly GeneratedFile[] {
  const contents = `import type { MiddlewareFunction } from '@setu-ts/common';

/**
 * The ${names.kebab} policy: middleware attached to the pages or routes that need it.
 *
 * Respond WITHOUT calling \`next()\` to stop the request (for a rate limit or an
 * upload check, say); call \`next()\` to let it through. As written it lets every
 * request through.
 *
 * On a full-stack project, attach it to a page by its React Router route id
 * under the starter's \`reactRouter\` option in \`setu.config.ts\`;
 * \`on: 'action'\` runs it only for the page's action requests (POST, PUT, PATCH,
 * DELETE):
 *
 * \`\`\`typescript
 * reactRouter: {
 *   pagePolicies: {
 *     'routes/_app/orders._index': { on: 'action', middleware: [${names.camel}Policy()] },
 *   },
 * },
 * \`\`\`
 *
 * On a kernel route, list it in the route's own middleware:
 *
 * \`\`\`typescript
 * app.router.post('/orders', {
 *   handler: (ctx) => ctx.response.json({ ok: true }),
 *   middleware: [${names.camel}Policy()],
 * });
 * \`\`\`
 *
 * It is not a global middleware: for one that runs on every request, use
 * \`setu generate middleware\`.
 *
 * @returns The policy middleware
 */
export function ${names.camel}Policy(): MiddlewareFunction {
  return async (_ctx, next) => {
    await next();
  };
}
`;
  return [{ path: `src/policies/${names.kebab}.policy.ts`, contents }];
}
