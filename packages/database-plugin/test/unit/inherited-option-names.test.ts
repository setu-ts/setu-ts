import { expect, it } from 'vitest';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';

/** Options whose old name is a getter on the prototype, as a configuration class has it. */
function inheriting(oldName: string, own: object): never {
  const base = Object.defineProperty({}, oldName, { get: () => 5 });
  return Object.assign(Object.create(base), own) as never;
}

it.each([
  ['DatabasePlugin', (options: never) => DatabasePlugin({ type: 'memory', options })],
  ['PrismaAdapter', (options: never) => new PrismaAdapter(options)],
  ['DrizzleAdapter', (options: never) => new DrizzleAdapter(options)],
])('%s refuses an inherited transactionTimeout', (_name, create) => {
  expect(() => create(inheriting('transactionTimeout', {}))).toThrow(
    "renamed to 'transactionTimeoutMs'",
  );
});
