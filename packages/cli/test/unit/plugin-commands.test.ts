import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { createFakeApp, type FakeApp, type FakeCommand } from '../fixtures/fake-app.ts';
import { parseArgs } from '../../src/args.ts';
import { VERSION } from '../../src/version.ts';
import { dispatchPluginCommand, runCommandsListing } from '../../src/commands/plugin-commands.ts';

const CONFIG = '/app/setu.config.ts';

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  readonly app: FakeApp;
  list(argv?: readonly string[]): Promise<number>;
  dispatch(name: string, argv?: readonly string[]): Promise<number>;
}

/**
 * Builds a harness whose project has a config module exporting the given app.
 */
function harness(
  app: FakeApp = createFakeApp(),
  options: { readonly withConfig?: boolean; readonly loadFails?: string } = {},
): Harness {
  const fs = createFakeFs(
    options.withConfig === false
      ? {}
      : {
          [CONFIG]:
            "import { createApplication } from '@setu-ts/kernel';\nexport const createApp = () => createApplication();\n",
        },
  );
  const out = createRecorder();
  const err = createRecorder();
  const deps = {
    fs,
    cwd: '/app',
    log: out.sink,
    error: err.sink,
    loadApp: (_url: string) =>
      options.loadFails === undefined
        ? Promise.resolve({ createApp: () => app })
        : Promise.reject(new Error(options.loadFails)),
  };
  return {
    fs,
    out,
    err,
    app,
    list: (argv = []) => runCommandsListing(parseArgs(argv), deps),
    dispatch: (name, argv = []) => dispatchPluginCommand(name, parseArgs(argv), deps),
  };
}

const noop: FakeCommand['handler'] = () => {};

it('V11-15 omits shadowed built-ins, keeps siblings and warns only on listing', async () => {
  const commands = [
    { name: 'agents', handler: noop },
    { name: 'g', handler: noop },
    { name: 'db:migrate', handler: noop },
  ];
  const listing = harness(createFakeApp(commands));
  expect(await listing.list()).toBe(0);
  expect(listing.out.text()).toContain('db:migrate');
  expect(listing.out.text()).not.toMatch(/ agents| g\n/);
  expect(listing.err.lines).toEqual([
    "plugin command 'agents' is shadowed by the built-in `setu agents`; rename it",
    "plugin command 'g' is shadowed by the built-in `setu g`; rename it",
  ]);
  const dispatch = harness(createFakeApp(commands));
  expect(await dispatch.dispatch('db:migrate')).toBe(0);
  expect(dispatch.err.lines).toEqual([]);
  const only = harness(createFakeApp([{ name: 'help', handler: noop }]));
  expect(await only.list()).toBe(0);
  expect(only.out.text()).not.toContain(' help');
  expect(only.err.lines).toHaveLength(1);
  // Registered but all shadowed is not "none registered" (CodeRabbit #560).
  expect(only.out.text()).toContain('No plugin commands are available');
  expect(only.out.text()).not.toContain('ctx.cli.register');
});

describe('runCommandsListing', () => {
  it('retains plugin-command purpose wording when the application factory throws', async () => {
    const h = harness();
    expect(
      await runCommandsListing(parseArgs([]), {
        fs: h.fs,
        cwd: '/app',
        log: h.out.sink,
        error: h.err.sink,
        loadApp: () =>
          Promise.resolve().then(() => ({
            createApp: () => {
              throw new Error('factory failed');
            },
          })),
      }),
    ).toBe(1);
    expect(h.err.text()).toContain('Plugin commands are unavailable in this project');
    expect(h.err.text()).not.toContain('pass `--input');
  });
  it('lists the registered commands and exits 0', async () => {
    const h = harness(
      createFakeApp([
        { name: 'db:migrate', handler: noop },
        { name: 'cache:clear', handler: noop },
      ]),
    );
    expect(await h.list()).toBe(0);
    expect(h.out.text()).toContain(`npx @setu-ts/cli@${VERSION} cache:clear`);
    expect(h.out.text()).toContain(`npx @setu-ts/cli@${VERSION} db:migrate`);
  });

  it('sorts the listing so output is stable', async () => {
    const h = harness(
      createFakeApp([
        { name: 'z:last', handler: noop },
        { name: 'a:first', handler: noop },
      ]),
    );
    await h.list();
    expect(h.out.text().indexOf('a:first')).toBeLessThan(h.out.text().indexOf('z:last'));
  });

  it('exits 0 with an explanation when nothing is registered', async () => {
    const h = harness(createFakeApp([]));
    expect(await h.list()).toBe(0);
    expect(h.out.text()).toContain('No plugin commands are registered');
    expect(h.out.text()).toContain('ctx.cli.register');
  });

  it('exits 1 naming setu.config.ts when the project has none', async () => {
    const h = harness(createFakeApp(), { withConfig: false });
    expect(await h.list()).toBe(1);
    expect(h.err.text()).toContain('No setu.config.ts found at /app/setu.config.ts');
    expect(h.err.text()).toContain('setu new');
  });

  it('exits 1 when the application fails to load', async () => {
    const h = harness(createFakeApp(), { loadFails: 'syntax error' });
    expect(await h.list()).toBe(1);
    expect(h.err.text()).toContain('syntax error');
  });

  it('exits 1 when the application fails to start', async () => {
    const h = harness(createFakeApp([], { failStart: 'no runtime capability' }));
    expect(await h.list()).toBe(1);
    expect(h.err.text()).toContain('no runtime capability');
  });
});

describe('an unknown name in a project that does not start', () => {
  it('is reported beside the reason the application gives', async () => {
    const h = harness(createFakeApp([], { failStart: 'no runtime capability' }));
    expect(await h.dispatch('genrate')).toBe(1);
    expect(h.err.text()).toContain('no runtime capability');
    expect(h.err.text()).toContain(
      'genrate is not a `setu` command, and the application that could provide it did not start.',
    );
  });

  it('is not said of a command that fails after the start', async () => {
    const failing = {
      name: 'db',
      description: 'd',
      handler: () => {
        throw new Error('broken');
      },
    };
    const h = harness(createFakeApp([failing]));
    expect(await h.dispatch('db')).toBe(1);
    expect(h.err.text()).not.toContain('did not start');
  });
});

describe('the no-socket boot', () => {
  for (const stage of ['load', 'start'] as const) {
    it(`observes interruption after ${stage} without running a handler`, async () => {
      const controller = new AbortController();
      let ran = false;
      const app = createFakeApp([
        {
          name: 'probe:run',
          handler: () => {
            ran = true;
          },
        },
      ]);
      const err = createRecorder();
      const start = app.start;
      app.start = async () => {
        await start();
        if (stage === 'start') controller.abort();
      };
      const deps = {
        fs: createFakeFs({ [CONFIG]: 'x' }),
        cwd: '/app',
        log: () => {},
        error: err.sink,
        interrupt: controller.signal,
        loadApp: () => {
          if (stage === 'load') controller.abort();
          return Promise.resolve({ createApp: () => app });
        },
      };
      expect(await dispatchPluginCommand('probe:run', parseArgs([]), deps)).toBe(130);
      expect(ran).toBe(false);
      expect(app.isStarted()).toBe(false);
      expect(app.stopCount()).toBe(stage === 'start' ? 1 : 0);
    });
  }

  it('reports failed shutdown honestly while keeping an interrupted outcome', async () => {
    const controller = new AbortController();
    const app = createFakeApp(
      [
        {
          name: 'probe:run',
          handler: () => {
            controller.abort();
          },
        },
      ],
      { failStop: 'cannot close pool' },
    );
    const err = createRecorder();
    expect(
      await dispatchPluginCommand('probe:run', parseArgs([]), {
        fs: createFakeFs({ [CONFIG]: 'x' }),
        cwd: '/app',
        log: () => {},
        error: err.sink,
        interrupt: controller.signal,
        loadApp: () => Promise.resolve({ createApp: () => app }),
      }),
    ).toBe(130);
    expect(err.text()).toContain('cannot close pool');
    expect(err.text()).toContain('plugin command stopped');
    expect(err.text()).not.toContain('teardown completed');
  });

  it('starts the application with NO port, so discovery binds nothing', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    await h.list();
    expect(h.app.startCalls).toEqual([undefined]);
  });

  it('tears the application down after a successful listing', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    await h.list();
    expect(h.app.stopCount()).toBe(1);
    expect(h.app.isStarted()).toBe(false);
  });

  it('tears down after a successful dispatch', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    await h.dispatch('db:migrate');
    expect(h.app.stopCount()).toBe(1);
  });

  it('tears down when the handler throws', async () => {
    const h = harness(
      createFakeApp([
        {
          name: 'db:migrate',
          handler: () => {
            throw new Error('migration failed');
          },
        },
      ]),
    );
    expect(await h.dispatch('db:migrate')).toBe(1);
    expect(h.app.stopCount()).toBe(1);
  });

  it('tears down when the command is not found', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    await h.dispatch('nope');
    expect(h.app.stopCount()).toBe(1);
  });

  describe('a failing teardown', () => {
    const failing = (name: string, handler: () => void) =>
      createFakeApp([{ name, handler }], { failStop: 'pool drain timed out' });

    it('does NOT mask a successful command', async () => {
      // Reporting exit 1 here would invite the user to re-run a
      // non-idempotent command that already succeeded.
      let ran = false;
      const h = harness(
        failing('db:migrate', () => {
          ran = true;
        }),
      );
      expect(await h.dispatch('db:migrate')).toBe(0);
      expect(ran).toBe(true);
    });

    it('still reports the shutdown problem on stderr', async () => {
      const h = harness(failing('db:migrate', () => {}));
      await h.dispatch('db:migrate');
      expect(h.err.text()).toContain('did not shut down cleanly');
      expect(h.err.text()).toContain('pool drain timed out');
    });

    it('does not mask a successful listing either', async () => {
      const h = harness(failing('db:migrate', () => {}));
      expect(await h.list()).toBe(0);
      expect(h.out.text()).toContain('db:migrate');
    });

    it('lets the original failure win when the handler also threw', async () => {
      const h = harness(
        createFakeApp(
          [
            {
              name: 'db:migrate',
              handler: () => {
                throw new Error('migration failed');
              },
            },
          ],
          { failStop: 'pool drain timed out' },
        ),
      );
      expect(await h.dispatch('db:migrate')).toBe(1);
      expect(h.err.text()).toContain('migration failed');
    });
  });

  it('does not leave a half-started application after a failed start', async () => {
    const h = harness(createFakeApp([], { failStart: 'boom' }));
    await h.list();
    // stop() is still called; the kernel makes it a no-op when start() threw.
    expect(h.app.isStarted()).toBe(false);
    expect(h.app.stopCount()).toBe(0);
  });
});

describe('non-Error failures', () => {
  /** An app whose lifecycle rejects with a bare value rather than an Error. */
  function rawFailing(stage: 'start' | 'stop') {
    const app = {
      services: { getAll: () => [{ name: 'db:migrate', handler: () => {} }] },
      start: () => (stage === 'start' ? Promise.reject('EPERM') : Promise.resolve()),
      stop: () => (stage === 'stop' ? Promise.reject('EBUSY') : Promise.resolve()),
    };
    const err = createRecorder();
    const deps = {
      fs: createFakeFs({ [CONFIG]: 'x' }),
      cwd: '/app',
      log: () => {},
      error: err.sink,
      loadApp: () => Promise.resolve({ createApp: () => app as unknown as FakeApp }),
    };
    return { err, deps };
  }

  it('stringifies a non-Error start rejection in the listing', async () => {
    const { err, deps } = rawFailing('start');
    expect(await runCommandsListing(parseArgs([]), deps)).toBe(1);
    expect(err.text()).toContain('EPERM');
  });

  it('stringifies a non-Error start rejection in dispatch', async () => {
    const { err, deps } = rawFailing('start');
    expect(await dispatchPluginCommand('db:migrate', parseArgs([]), deps)).toBe(1);
    expect(err.text()).toContain('EPERM');
  });

  it('stringifies a non-Error teardown rejection without masking success', async () => {
    const { err, deps } = rawFailing('stop');
    expect(await dispatchPluginCommand('db:migrate', parseArgs([]), deps)).toBe(0);
    expect(err.text()).toContain('did not shut down cleanly');
    expect(err.text()).toContain('EBUSY');
  });
});

describe('dispatchPluginCommand', () => {
  it('runs the matching handler and exits 0', async () => {
    let ran = false;
    const h = harness(
      createFakeApp([
        {
          name: 'db:migrate',
          handler: () => {
            ran = true;
          },
        },
      ]),
    );
    expect(await h.dispatch('db:migrate')).toBe(0);
    expect(ran).toBe(true);
  });

  it('passes the trailing positionals to the handler', async () => {
    let seen: readonly string[] | undefined;
    const h = harness(
      createFakeApp([
        {
          name: 'db:migrate',
          handler: (args) => {
            seen = args;
          },
        },
      ]),
    );
    await h.dispatch('db:migrate', ['--dir', '/app', 'up', '3']);
    expect(seen).toEqual(['up', '3']);
  });

  it('awaits an async handler', async () => {
    let done = false;
    const h = harness(
      createFakeApp([
        {
          name: 'db:migrate',
          handler: async () => {
            await Promise.resolve();
            done = true;
          },
        },
      ]),
    );
    expect(await h.dispatch('db:migrate')).toBe(0);
    expect(done).toBe(true);
  });

  it('exits 1 with the handler message when it throws', async () => {
    const h = harness(
      createFakeApp([
        {
          name: 'db:migrate',
          handler: () => {
            throw new Error('migration failed');
          },
        },
      ]),
    );
    expect(await h.dispatch('db:migrate')).toBe(1);
    expect(h.err.text()).toContain('migration failed');
  });

  it('exits 2 listing what IS available when the command is unknown', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    expect(await h.dispatch('db:rollback')).toBe(2);
    expect(h.err.text()).toContain('Unknown command: db:rollback');
    expect(h.err.text()).toContain('db:migrate');
  });

  it('says so when the app registers no commands at all', async () => {
    const h = harness(createFakeApp([]));
    expect(await h.dispatch('db:migrate')).toBe(2);
    expect(h.err.text()).toContain('registers no plugin commands');
  });

  it('exits 2 naming setu.config.ts when the project has none', async () => {
    const h = harness(createFakeApp(), { withConfig: false });
    expect(await h.dispatch('db:migrate')).toBe(2);
    expect(h.err.text()).toContain('Unknown command: db:migrate');
    expect(h.err.text()).toContain('No setu.config.ts found');
  });

  it('never boots when the project has no config module', async () => {
    const h = harness(createFakeApp(), { withConfig: false });
    await h.dispatch('db:migrate');
    expect(h.app.startCalls).toEqual([]);
  });
});

describe('duplicate registrations', () => {
  const duplicated = () =>
    createFakeApp([
      { name: 'db:migrate', handler: noop },
      { name: 'db:migrate', handler: noop },
      { name: 'cache:clear', handler: noop },
    ]);

  it('refuses to dispatch, exiting 1', async () => {
    const h = harness(duplicated());
    expect(await h.dispatch('db:migrate')).toBe(1);
  });

  it('runs NEITHER handler', async () => {
    let runs = 0;
    const count = () => {
      runs++;
    };
    const h = harness(
      createFakeApp([
        { name: 'db:migrate', handler: count },
        { name: 'db:migrate', handler: count },
      ]),
    );
    await h.dispatch('db:migrate');
    expect(runs).toBe(0);
  });

  it('names the command and how many plugins registered it', async () => {
    const h = harness(duplicated());
    await h.dispatch('db:migrate');
    expect(h.err.text()).toContain('"db:migrate" is registered 2 times');
    expect(h.err.text()).toContain('plugin load order');
  });

  it('refuses the listing too, rather than showing an ambiguous table', async () => {
    const h = harness(duplicated());
    expect(await h.list()).toBe(1);
    expect(h.err.text()).toContain('registered 2 times');
  });

  it('still refuses when the duplicate is not the command being run', async () => {
    const h = harness(duplicated());
    expect(await h.dispatch('cache:clear')).toBe(1);
  });
});

describe('--config and --dir', () => {
  it('loads from the --config override', async () => {
    const fs = createFakeFs({ '/app/wiring.ts': 'x' });
    const err = createRecorder();
    let seen: string | undefined;
    const code = await runCommandsListing(parseArgs(['--config', 'wiring.ts']), {
      fs,
      cwd: '/app',
      log: () => {},
      error: err.sink,
      loadApp: (url) => {
        seen = url;
        return Promise.resolve({ createApp: () => createFakeApp([]) });
      },
    });
    expect(code).toBe(0);
    expect(seen).toBe('file:///app/wiring.ts');
  });

  it('anchors a relative --dir to the working directory', async () => {
    const fs = createFakeFs({ '/work/proj/setu.config.ts': 'x' });
    let seen: string | undefined;
    const code = await runCommandsListing(parseArgs(['--dir', 'proj']), {
      fs,
      cwd: '/work',
      log: () => {},
      error: () => {},
      loadApp: (url) => {
        seen = url;
        return Promise.resolve({ createApp: () => createFakeApp([]) });
      },
    });
    expect(code).toBe(0);
    expect(seen).toBe('file:///work/proj/setu.config.ts');
  });
});

describe('a Deno project the Node CLI cannot import', () => {
  it('is refused before the config is loaded, naming deno install', async () => {
    let loaded = false;
    const err = createRecorder();
    const code = await dispatchPluginCommand('db:migrate', parseArgs([]), {
      fs: createFakeFs({ [CONFIG]: 'x', '/app/deno.json': '{"nodeModulesDir":"auto"}' }),
      cwd: '/app',
      log: () => {},
      error: err.sink,
      loadApp: () => {
        loaded = true;
        return Promise.resolve({ createApp: () => createFakeApp() });
      },
    });
    expect(code).toBe(1);
    expect(loaded).toBe(false);
    expect(err.text()).toContain('deno install');
  });
});

describe('V13-165 unknown command suggests the nearest built-in', () => {
  it('suggests generate for a typo, with a config present', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    expect(await h.dispatch('genrate')).toBe(2);
    expect(h.err.text()).toContain('Unknown command: genrate.');
    expect(h.err.text()).toContain('Did you mean `setu generate`?');
  });

  it('suggests generate even when the project has no config module', async () => {
    const h = harness(createFakeApp(), { withConfig: false });
    expect(await h.dispatch('genrate')).toBe(2);
    expect(h.err.text()).toContain('Did you mean `setu generate`?');
    expect(h.err.text()).toContain('No setu.config.ts found');
  });

  it('never suggests a plugin command, only a built-in (negative)', async () => {
    // `db:migrat` is ONE edit from the plugin command `db:migrate`, so if plugin
    // commands ever became suggestion candidates this test fails; the old
    // `db:rollback` input was beyond the cutoff either way and could not fail.
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    expect(await h.dispatch('db:migrat')).toBe(2);
    expect(h.err.text()).toContain('Unknown command: db:migrat.');
    expect(h.err.text()).not.toContain('Did you mean');
  });

  it('gives no suggestion for a name far from every built-in (negative)', async () => {
    const h = harness(createFakeApp([{ name: 'db:migrate', handler: noop }]));
    expect(await h.dispatch('xyzzyq')).toBe(2);
    expect(h.err.text()).not.toContain('Did you mean');
  });
});

describe('an unknown flag after a mistyped built-in command', () => {
  it('suggests the command and no flag, without booting the application', async () => {
    for (const [argv, flag] of [
      [['--json'], 'json'],
      [['--dry-run'], 'dry-run'],
    ] as const) {
      let loaded = false;
      const err = createRecorder();
      const code = await dispatchPluginCommand('chek', parseArgs(argv), {
        fs: createFakeFs({ [CONFIG]: 'x' }),
        cwd: '/app',
        log: () => {},
        error: err.sink,
        loadApp: () => {
          loaded = true;
          return Promise.resolve({ createApp: () => createFakeApp() });
        },
      });
      expect(code).toBe(2);
      expect(loaded).toBe(false);
      expect(err.lines).toEqual([
        `Unknown option \`--${flag}\` for \`setu chek\`. Did you mean \`setu check\`?`,
      ]);
    }
  });

  it.each([
    // One `-` segment naming a built-in is a plugin command, not a typo of it.
    ['db-check', '--dirr=x', '`--dir`'],
    ['user-add', '--dirr=x', '`--dir`'],
    ['outbox-sync', '--dirr=x', '`--dir`'],
    // A whole name near a built-in may be either, so both are suggested.
    ['news', '--dirr=x', '`setu new` or `--dir`'],
  ])('suggests for %s %s: %s', async (name, flag, meant) => {
    const err = createRecorder();
    const code = await dispatchPluginCommand(name, parseArgs([flag]), {
      fs: createFakeFs({ [CONFIG]: 'x' }),
      cwd: '/app',
      log: () => {},
      error: err.sink,
      loadApp: () => Promise.resolve({ createApp: () => createFakeApp() }),
    });
    expect(code).toBe(2);
    expect(err.lines).toEqual([
      `Unknown option \`--dirr\` for \`setu ${name}\`. Did you mean ${meant}?`,
    ]);
  });

  it('still suggests the nearest flag when no built-in is near', async () => {
    const err = createRecorder();
    const code = await dispatchPluginCommand('db:migrate', parseArgs(['--dirr=x']), {
      fs: createFakeFs({ [CONFIG]: 'x' }),
      cwd: '/app',
      log: () => {},
      error: err.sink,
      loadApp: () => Promise.resolve({ createApp: () => createFakeApp() }),
    });
    expect(code).toBe(2);
    expect(err.text()).toContain('Did you mean `--dir`?');
  });
});
