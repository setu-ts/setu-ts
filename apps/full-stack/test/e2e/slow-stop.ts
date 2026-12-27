/** Preloaded into `dev.ts` by a test: the application takes 600 ms longer to stop. */
import { createApplication } from '@setu-ts/kernel';

const application = Object.getPrototypeOf(createApplication()) as { stop(): Promise<void> };
const stop = application.stop;
application.stop = async function (): Promise<void> {
  await stop.call(this);
  await new Promise((resolve) => setTimeout(resolve, 600));
  process.stdout.write('Application stopped\n');
};

// A listener that was there before Vite's must stay.
process.on('SIGTERM', () => process.stdout.write('Preload saw SIGTERM\n'));
