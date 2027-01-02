/**
 * The application lifecycle used by a Worker runner.
 *
 * @since 0.15.0
 */
export interface WorkerApplication {
  /** Starts the application without a port. */
  start(): Promise<void>;
  /** Stops the application. */
  stop(): Promise<void>;
}

/** One application and the invocations using it. */
interface IBootedApp<TApp> {
  readonly app: Promise<TApp>;
  started: boolean;
  /** The number of invocations using this application. */
  active: number;
  lastUse: number;
  retired: boolean;
}

/**
 * Two apps cover a gradual deployment, where requests for two versions of the
 * Worker can alternate in one isolate.
 */
const MAX_APPS = 2;
/** Retire an application after this many uses of other applications. */
const RETIRE_AFTER_USES = 100;

/**
 * Builds and starts an application on first use of an environment object.
 * Share the returned function across Worker handlers to reuse the application.
 * An application is released when the handler settles, which can be before a
 * streamed body ends; `ctx.defer` in the route makes stopping wait for it.
 *
 * @param build - The factory for the invocation's environment
 * @param waitUntil - The platform sink that keeps startup alive
 * @returns A function that runs work with the started application
 * @since 0.15.0
 */
export function createApplicationRunner<TApp extends WorkerApplication>(
  build: (env: Record<string, unknown>) => TApp | Promise<TApp>,
  waitUntil: (promise: Promise<unknown>) => void,
): <T>(env: Record<string, unknown>, use: (app: TApp) => Promise<T>) => Promise<T> {
  // A bindings-only deploy can reuse the isolate and supply a new env object.
  // The map is ordered from least to most recently used.
  const apps = new Map<Record<string, unknown>, IBootedApp<TApp>>();
  let uses = 0;

  /**
   * Builds and starts the application for one `env`.
   *
   * Workers start without binding a port.
   */
  async function boot(env: Record<string, unknown>): Promise<TApp> {
    const app = await build(env);
    await app.start();
    return app;
  }

  /**
   * Returns the application for `env`, building it on first use. Every call
   * must be paired with `release`, in a `finally`.
   */
  function acquire(env: Record<string, unknown>): IBootedApp<TApp> {
    let entry = apps.get(env);
    if (entry === undefined) {
      const created: IBootedApp<TApp> = {
        app: boot(env),
        started: false,
        active: 0,
        lastUse: 0,
        retired: false,
      };
      // The startup may outlive the request that began it.
      waitUntil(created.app.catch(() => undefined));
      created.app.then(
        () => {
          // Retire other applications only after this one starts.
          created.started = true;
          retireStale(created);
        },
        () => {
          // A failed boot is forgotten, so the next request retries it.
          if (apps.get(env) === created) apps.delete(env);
        },
      );
      entry = created;
    } else {
      apps.delete(env);
    }
    // Re-inserting keeps the Map ordered least recently used first.
    apps.set(env, entry);
    entry.active++;
    entry.lastUse = ++uses;
    if (entry.started) retireStale(entry);
    return entry;
  }

  /** Ends one request's or batch's hold on its application. */
  function release(entry: IBootedApp<TApp>): void {
    entry.active--;
    if (entry.retired && entry.active === 0) stopQuietly(entry);
  }

  /**
   * Runs work with the started application and releases it when the work ends.
   *
   * @param env - The platform bindings for this invocation
   * @param use - The handler using the started application
   * @returns The handler result
   */
  async function withApplication<T>(
    env: Record<string, unknown>,
    use: (app: TApp) => Promise<T>,
  ): Promise<T> {
    const booted = acquire(env);
    try {
      const app = await booted.app.catch((error: unknown) => {
        // This request could not wait for the startup: the next one starts again.
        if (apps.get(env) === booted) apps.delete(env);
        throw error;
      });
      return await use(app);
    } finally {
      release(booted);
    }
  }

  /** Retires least-recently-used applications and applications past the use threshold. */
  function retireStale(current: IBootedApp<TApp>): void {
    for (const [env, entry] of apps) {
      if (entry === current) continue;
      if (apps.size > MAX_APPS || uses - entry.lastUse >= RETIRE_AFTER_USES) {
        apps.delete(env);
        entry.retired = true;
        if (entry.active === 0) stopQuietly(entry);
      }
    }
  }

  /** Stops a retired application and ignores stop failures. */
  function stopQuietly(entry: IBootedApp<TApp>): void {
    void entry.app.then((app) => app.stop()).catch(() => {});
  }

  return withApplication;
}
