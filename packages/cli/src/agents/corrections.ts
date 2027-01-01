/** Wrong/right correction pairs for the agent brief. */
import { hasPackage } from './not-installed.ts';
import type { ProjectFacts } from './facts.ts';

/**
 * A correction's applicability and the packages whose exports its right side uses.
 *
 * @since 0.14.1
 */
export interface ICorrection {
  readonly id: string;
  readonly packages: readonly string[];
  readonly applies: (facts: ProjectFacts) => boolean;
  /** The addable package `right` imports from; one a starter provides may be undeclared. */
  readonly importsFrom?: string;
  /** One short prose clause; may hold a code span. */
  readonly wrong: string;
  /**
   * ONE TypeScript expression or statement of the right shape, or a
   * `setu add <name>` command. With `importsFrom`, the brief adds the
   * `setu add` step itself when the manifest does not declare the package.
   * Every code form is compiled against the real packages by
   * `test/brief-fence-compiler.test.ts`; the command form carries no code.
   */
  readonly right: string;
}

/**
 * Fixed order is the order in the generated brief. Placement variants of one
 * pair carry mutually exclusive `applies`, so exactly one renders per project.
 *
 * @since 0.14.1
 */
export const CORRECTIONS: readonly ICorrection[] = [
  {
    id: 'rate-limit',
    packages: ['auth-plugin', 'react-router-plugin'],
    importsFrom: 'auth-plugin',
    applies: (f) => hasPackage(f, 'auth-plugin') && hasPackage(f, 'react-router-plugin'),
    wrong: 'a `Map` of attempt times kept in a service or page action',
    right:
      "const pagePolicies: Record<string, PagePolicy> = { 'routes/_app/invite._index': { on: 'action', intent: 'invite', middleware: [rateLimitMiddleware({ windowMs: 60_000, max: 5, keyGenerator: (ctx) => { const email = (ctx.state.get(SESSION_STATE_KEY) as ISession | undefined)?.get<string>('userEmail'); return email === undefined || email === '' ? defaultRateLimitKey(ctx) : `user:${email}`; } })] } };",
  },
  {
    id: 'rate-limit',
    packages: ['auth-plugin'],
    importsFrom: 'auth-plugin',
    applies: (f) =>
      hasPackage(f, 'auth-plugin') &&
      !hasPackage(f, 'react-router-plugin') &&
      f.runtime !== 'cloudflare-workers',
    wrong: 'a `Map` of attempt times kept in a service or page action',
    right:
      "const invite: RouteDefinition = { middleware: [rateLimitMiddleware({ windowMs: 60_000, max: 5, keyGenerator: (ctx) => { const email = (ctx.state.get(SESSION_STATE_KEY) as ISession | undefined)?.get<string>('userEmail'); return email === undefined || email === '' ? defaultRateLimitKey(ctx) : `user:${email}`; } })], handler };",
  },
  {
    // Each isolate counts in its own memory; a Durable Object counts for all of them.
    id: 'rate-limit',
    packages: ['auth-plugin', 'cloudflare-plugin'],
    importsFrom: 'auth-plugin',
    applies: (f) =>
      hasPackage(f, 'auth-plugin') &&
      !hasPackage(f, 'react-router-plugin') &&
      f.runtime === 'cloudflare-workers',
    wrong: 'a `Map` of attempt times kept in a service or page action',
    right:
      "const invite: RouteDefinition = { middleware: [rateLimitMiddleware({ windowMs: 60_000, max: 5, store: new DurableObjectRateLimitStore(env.RATE_LIMITS, runtime, { namespace: '<project>' }), keyGenerator: (ctx) => { const email = (ctx.state.get(SESSION_STATE_KEY) as ISession | undefined)?.get<string>('userEmail'); return email === undefined || email === '' ? defaultRateLimitKey(ctx) : `user:${email}`; } })], handler };",
  },
  {
    id: 'upload',
    packages: ['storage-plugin', 'react-router-plugin'],
    importsFrom: 'storage-plugin',
    applies: (f) => hasPackage(f, 'storage-plugin') && hasPackage(f, 'react-router-plugin'),
    wrong: 'hand-written size and type checks on a form file',
    right:
      "const pagePolicies: Record<string, PagePolicy> = { 'routes/_app/upload._index': { on: 'action', middleware: [createUploadMiddleware({ maxSize: 900 * 1024, allowedMimeTypes: ['image/png', 'image/jpeg'] })] } };",
  },
  {
    id: 'upload',
    packages: ['storage-plugin'],
    importsFrom: 'storage-plugin',
    applies: (f) => hasPackage(f, 'storage-plugin') && !hasPackage(f, 'react-router-plugin'),
    wrong: 'hand-written size and type checks on a form file',
    right:
      "const upload: RouteDefinition = { maxBodyBytes: 6 * 1024 * 1024, middleware: [createUploadMiddleware({ maxSize: 5 * 1024 * 1024, allowedMimeTypes: ['image/png', 'image/jpeg'] })], handler };",
  },
  {
    id: 'module-cache',
    packages: ['cache-plugin'],
    applies: (f) => hasPackage(f, 'cache-plugin'),
    wrong: 'a module-level `Map` used as a cache',
    right: 'const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);',
  },
  {
    id: 'module-cache',
    packages: ['cache-plugin'],
    applies: (f) => !hasPackage(f, 'cache-plugin') && f.runtime !== 'cloudflare-workers',
    wrong: 'a module-level `Map` used as a cache',
    right: 'setu add cache',
  },
  {
    // `setu add` refuses the cache plugin on Workers; CloudflarePlugin's `cache`
    // option serves the capability from a KV binding there.
    id: 'module-cache',
    packages: ['cloudflare-plugin'],
    importsFrom: 'cloudflare-plugin',
    applies: (f) => !hasPackage(f, 'cache-plugin') && f.runtime === 'cloudflare-workers',
    wrong: 'a module-level `Map` used as a cache',
    right: "CloudflarePlugin({ env, cache: { binding: 'CACHE_KV' } })",
  },
  {
    id: 'own-api',
    packages: ['react-router-plugin'],
    applies: (f) => hasPackage(f, 'react-router-plugin'),
    wrong: "`fetch('/api/…')` from a page",
    right:
      'export const action = async ({ context }: { context: RouterLoadContext }) => getService(context, TOKEN).invite();',
  },
];
