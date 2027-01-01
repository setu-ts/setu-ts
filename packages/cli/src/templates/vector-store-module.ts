/**
 * The project-local vector-store adapter module `setu add vector-store` writes
 * for the adapters that need an application-owned client.
 *
 * The client is built in its OWN module rather than inline in `setu.config.ts`,
 * for the reason `templates/node-redis.ts` gives: the configuration classifier
 * (`devtool/sources.ts`) accepts only framework and relative imports, so an
 * `import { QdrantClient } from '@qdrant/js-client-rest'` line there made the
 * whole configuration unclassifiable (`setu.W001`), which hid every other
 * wiring finding. A relative import of this module keeps it decidable.
 *
 * @module
 */

import type { GeneratedFile } from '../utils/file-writer.ts';
import type { TargetRuntime } from '../constants.ts';
import type { ComposeBacking } from '../workspace/transport.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';

/** The module's path, relative to the project root. */
export const VECTOR_STORE_MODULE_PATH = 'src/vector-store.ts';

/** The module's exported factory, called once in the plugin's `adapter` option. */
export const VECTOR_STORE_FACTORY = 'vectorStoreAdapter';

/** The adapters whose module this file renders. */
export type ModuleAdapter = 'qdrant' | 'pgvector';

/**
 * The connection each module adapter reads, with its local default and the
 * address tests use. Tests read only `.env.test`, so without a test address
 * they fall back to the local default and write into the development
 * database. pgvector's test address is the same server's `_test` database;
 * Qdrant has no separate database, so its test address is the local one.
 */
export const VECTOR_STORE_CONNECTION: Readonly<
  Record<
    ModuleAdapter,
    {
      readonly variable: string;
      readonly localDefault: string;
      readonly testDefault: string;
    }
  >
> = {
  qdrant: {
    variable: 'QDRANT_URL',
    localDefault: 'http://127.0.0.1:6333',
    testDefault: 'http://127.0.0.1:6333',
  },
  // 5433, not 5432: `setu add database` keeps 5432 for the PostgreSQL
  // service its own schema tools connect to, so the two never clash.
  pgvector: {
    variable: 'PGVECTOR_URL',
    localDefault: 'postgresql://postgres:postgres@127.0.0.1:5433/app',
    testDefault: 'postgresql://postgres:postgres@127.0.0.1:5433/app_test',
  },
};

/** The local Compose backing for each module adapter, in the shape broker arms use. */
export const VECTOR_STORE_COMPOSE: Readonly<
  Record<ModuleAdapter, { readonly name: string; readonly compose: ComposeBacking }>
> = {
  qdrant: {
    name: 'qdrant',
    compose: {
      services: `  qdrant:
    image: qdrant/qdrant:v1.20.0
    ports:
      - '127.0.0.1:\${QDRANT_PORT:-6333}:6333'
`,
      dependsOn: ['qdrant'],
      condition: 'service_started',
      memberEnv: { QDRANT_URL: 'http://qdrant:6333' },
    },
  },
  pgvector: {
    name: 'pgvector',
    compose: {
      services: `  pgvector:
    image: pgvector/pgvector:0.8.1-pg16
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: app
    ports:
      - '127.0.0.1:\${PGVECTOR_PORT:-5433}:5432'
    healthcheck:
      test: ['CMD', 'pg_isready', '-U', 'postgres']
      interval: 5s
      timeout: 3s
      retries: 10
`,
      dependsOn: ['pgvector'],
      condition: 'service_healthy',
      memberEnv: { PGVECTOR_URL: 'postgresql://postgres:postgres@pgvector:5432/app' },
    },
  },
};

/**
 * The local Compose backing for the PostgreSQL database `setu add database`
 * scaffolds for its drizzle and prisma arms, in the shape broker arms use.
 *
 * The host port is 5432 — the port the database's own DATABASE_URL default
 * names — while the pgvector vector store takes 5433, so a project that adds
 * both keeps one PostgreSQL per service. The container-side port stays 5432:
 * inside the stack every service hears PostgreSQL on its own port.
 */
export const POSTGRES_COMPOSE: { readonly name: string; readonly compose: ComposeBacking } = {
  name: 'postgres',
  compose: {
    services: `  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: app
    ports:
      - '127.0.0.1:\${POSTGRES_PORT:-5432}:5432'
    healthcheck:
      test: ['CMD', 'pg_isready', '-U', 'postgres']
      interval: 5s
      timeout: 3s
      retries: 10
`,
    dependsOn: ['postgres'],
    condition: 'service_healthy',
    memberEnv: { DATABASE_URL: 'postgresql://postgres:postgres@postgres:5432/app' },
  },
};

/** One environment read on one line — the same read on every runtime. */
function envRead(runtime: TargetRuntime, variable: string, fallback: string): string {
  return workspaceProfile(runtime)
    .envRead(variable, fallback)
    .replace(/\s*\n\s*/g, ' ');
}

/**
 * The factory's call, laid out the way `deno fmt` lays it out: a Deno project
 * is never formatted by the CLI, so the overflow layout is written here: the
 * object argument hugging its parentheses, one property per line. pgvector's URL
 * is a statement of its own that fits one line, because the two formatters break a
 * longer one differently. An npm target's Prettier pass keeps the same shapes.
 */
function factoryStatement(adapter: ModuleAdapter, url: string): string {
  return adapter === 'qdrant'
    ? `return new QdrantVectorStore({
    client: new QdrantClient({ url: ${url} }),
  });`
    : `const url = ${url};
  const db = drizzle({
    connection: { connectionString: url, connectionTimeoutMillis: 5_000, query_timeout: 15_000 },
  });`;
}

/**
 * The adapter module's file.
 *
 * @param adapter - Which adapter the module builds
 * @param runtime - The project's runtime, for its environment read
 * @returns The generated `src/vector-store.ts`
 */
export function vectorStoreModuleFile(
  adapter: ModuleAdapter,
  runtime: TargetRuntime,
): GeneratedFile {
  const { variable, localDefault } = VECTOR_STORE_CONNECTION[adapter];
  const url = envRead(runtime, variable, localDefault);
  const statement = factoryStatement(adapter, url);
  const contents =
    adapter === 'qdrant'
      ? `/**
 * The Qdrant adapter for VectorStorePlugin, with the application's own client.
 *
 * Built here rather than in setu.config.ts so that file keeps only framework and
 * relative imports, which \`setu check\` can read. Set a client \`timeout\` and an
 * \`apiKey\` for a deployed Qdrant; the adapter never closes this client.
 */
import { QdrantClient } from '@qdrant/js-client-rest';
import { QdrantVectorStore } from '@setu-ts/vector-store-plugin';

/**
 * Builds the adapter on ${variable}.
 *
 * @returns The adapter the plugin's \`adapter\` option takes
 */
export function ${VECTOR_STORE_FACTORY}(): QdrantVectorStore {
  ${statement}
}
`
      : `/**
 * The pgvector adapter for VectorStorePlugin, over the application's own pool.
 *
 * Built here rather than in setu.config.ts so that file keeps only framework and
 * relative imports, which \`setu check\` can read. The pool's time limits are set
 * here; change them for your database.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { PgVectorStore } from '@setu-ts/vector-store-plugin';

/**
 * Builds the adapter on ${variable}.
 *
 * @returns The adapter the plugin's \`adapter\` option takes
 */
export function ${VECTOR_STORE_FACTORY}(): PgVectorStore {
  ${statement}
  // Drizzle built the pool from the URL, so the adapter ends it at shutdown.
  return new PgVectorStore({ db, onClose: () => db.$client.end() });
}
`;
  return { path: VECTOR_STORE_MODULE_PATH, contents };
}
