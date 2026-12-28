import type { CloudflareWorkerEnv } from '@setu-ts/cloudflare-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';

/** The bindings this Worker's exports read. */
export interface WorkerEnvironment extends CloudflareWorkerEnv {
  readonly EXAMPLE_KV: { put(key: string, value: string): Promise<void> };
}

/** The Worker's `fetch` path, plus the started application its other exports reuse. */
export interface WorkerHandler {
  fetch(request: Request, env: WorkerEnvironment): Promise<Response>;
  /**
   * The application `fetch` started.
   *
   * The `queue` export must dispatch into this same application: a second one
   * would hold its own broker, and the subscriptions registered on one would be
   * invisible to the other.
   */
  application(env: WorkerEnvironment): Promise<IKernelApplication>;
}

/**
 * Starts the application once per isolate and shares it between invocations.
 *
 * Concurrent callers share one start. A start a caller could not wait for is
 * forgotten, so the next request starts again instead of the isolate failing for
 * its whole life.
 */
export function createWorkerHandler(
  build: (env: WorkerEnvironment) => IKernelApplication,
  waitUntil: (promise: Promise<unknown>) => void,
): WorkerHandler {
  let started: Promise<IKernelApplication> | undefined;

  const start = async (env: WorkerEnvironment): Promise<IKernelApplication> => {
    const app = build(env);
    await app.start();
    return app;
  };

  const application = (env: WorkerEnvironment): Promise<IKernelApplication> => {
    if (started === undefined) {
      started = start(env);
      // The start may outlive the request that began it.
      waitUntil(started.catch(() => undefined));
    }
    const attempt = started;
    return attempt.catch((error: unknown) => {
      if (started === attempt) started = undefined;
      throw error;
    });
  };

  return {
    fetch: (request, env) => application(env).then((app) => app.fetch(request)),
    application,
  };
}
