/* eslint-disable no-console -- a helper script prints the token and its refusal. */
import { parseEnv } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import { createApp } from '../setu.config.ts';
import { CAPABILITIES } from '@setu-ts/common';

/** The demo users `main.ts` seeds on first start. */
const DEMO_USERS = ['ada', 'bo', 'cy'] as const;

const asked = process.argv[2];
if (asked === undefined || !(DEMO_USERS as readonly string[]).includes(asked)) {
  console.error(`Usage: pnpm run token <user> — a demo user is one of: ${DEMO_USERS.join(', ')}.`);
  process.exit(2);
}

// The audit key is validated at plugin construction (factory time), before
// the config capability exists, so `.env` values must be in the environment
// before `createApp()` runs — the same loader `main.ts` uses. Runtime
// environment wins over the file.
const runtime = createRuntimeServices();
if (runtime.fs !== undefined && runtime.env['TEAMS_AUDIT_KEY'] === undefined) {
  try {
    const raw = await runtime.fs.readFile('.env');
    const fromFile = parseEnv(new TextDecoder().decode(raw));
    const writable = runtime.env as Record<string, string | undefined>;
    for (const [key, value] of Object.entries(fromFile)) {
      if (writable[key] === undefined) writable[key] = value;
    }
  } catch {
    // A missing .env is fine: every value can come from the environment.
  }
}

// The app's logs (startup, stop) go to STDOUT through the logger, which
// would pollute a captured `$(pnpm run token bo)`. For the script's lifetime
// every stdout write is routed to STDERR, so stdout carries ONLY the token —
// printed after the logger is restored, through the original channel. The
// logger writes strings without a callback; any callback or encoding in a
// write's arguments is forwarded untouched.
const stdoutWrite = process.stdout.write.bind(process.stdout);
const toStderr: typeof process.stdout.write = (chunk, ...rest) => {
  const callback = rest.find((argument) => typeof argument === 'function');
  const encoding = rest.find((argument) => typeof argument === 'string');
  if (typeof chunk === 'string') {
    return process.stderr.write(chunk, encoding as BufferEncoding | undefined, callback as never);
  }
  return process.stderr.write(chunk as Uint8Array, callback as never);
};
process.stdout.write = toStderr;

// The app starts without listening, so the script can run beside `pnpm start`:
// it signs with the same secret the running app resolves from `.env`, and the
// running app has already seeded the demo users.
const app = createApp();
await app.start();
let token: string;
try {
  const jwt = app.services.get(CAPABILITIES.JWT);
  token = await jwt.sign({ sub: asked }, { expiresIn: '1h' });
} finally {
  await app.stop();
  process.stdout.write = stdoutWrite;
}
process.stdout.write(`${token}\n`);
