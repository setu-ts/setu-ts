/* eslint-disable no-console -- a helper script prints the token and its refusal. */
import { createApp } from '../setu.config.ts';
import { CAPABILITIES } from '@setu-ts/common';

/** The demo users `main.ts` seeds on first start. */
const DEMO_USERS = ['ada', 'bo', 'cy'] as const;

const asked = process.argv[2];
if (asked === undefined || !(DEMO_USERS as readonly string[]).includes(asked)) {
  console.error(`Usage: pnpm run token <user> — a demo user is one of: ${DEMO_USERS.join(', ')}.`);
  process.exit(2);
}

// The app starts without listening, so the script can run beside `pnpm start`:
// it signs with the same secret the running app resolves from `.env`, and the
// running app has already seeded the demo users.
const app = createApp();
await app.start();
try {
  const jwt = app.services.get(CAPABILITIES.JWT);
  process.stdout.write(`${await jwt.sign({ sub: asked }, { expiresIn: '1h' })}\n`);
} finally {
  await app.stop();
}
