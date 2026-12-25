/** Command lines the schema tools run or refuse without a database URL. @module */

/**
 * Command lines run with `DATABASE_URL` unset against each generated config: `true` means the
 * tool runs the command (it never connects); a string means the tool refuses it for the missing
 * URL with an error containing that text (Prisma names the command, the Drizzle config the variable).
 * `add-database-tools.test.ts` runs the installed tools over this table.
 */
export const COMMAND_LINES: readonly (readonly ['drizzle' | 'prisma', string, true | string])[] = [
  ['drizzle', 'generate', true],
  ['drizzle', 'check', true],
  ['drizzle', '--config drizzle.config.ts generate', true],
  ['drizzle', '--config=drizzle.config.ts generate', true],
  ['drizzle', '--name init generate', true],
  ['drizzle', '--prefix timestamp generate', true],
  ['drizzle', 'migrate', 'DATABASE_URL is not set: set it in .env'],
  ['drizzle', 'push', 'DATABASE_URL is not set: set it in .env'],
  ['drizzle', '--config drizzle.config.ts migrate', 'DATABASE_URL is not set: set it in .env'],
  ['prisma', 'generate', true],
  ['prisma', 'validate', true],
  ['prisma', 'format', true],
  ['prisma', '--config ./prisma.config.ts generate', true],
  ['prisma', '--config=./prisma.config.ts validate', true],
  ['prisma', '--telemetry-information x validate', true],
  ['prisma', 'version', true],
  ['prisma', '--help', true],
  ['prisma', 'migrate diff --from-empty --to-schema prisma/schema.prisma --script', true],
  ['prisma', 'generate --sql', 'when using prisma generate --sql'],
  ['prisma', 'generate --sql=true', 'when using prisma generate --sql'],
  ['prisma', 'migrate status', 'when using prisma migrate status'],
  ['prisma', 'db push', 'when using prisma db push'],
  ['prisma', '--config ./prisma.config.ts migrate deploy', 'when using prisma migrate deploy'],
];
