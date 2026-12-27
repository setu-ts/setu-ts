/**
 * Option values of the SSE plugin: every member of its options interface,
 * checked with the shared fixture of odd values where the plugin and the
 * service each receive them, then the changed rules at the surface an
 * application uses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices, OptionChecks } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import type { SsePluginOptions } from '../../src/interfaces/index.ts';
import { SsePlugin } from '../../src/plugin/sse-plugin.ts';
import { resolveOptions, SseService } from '../../src/services/sse-service.ts';
import { SseConnection } from '../../src/connection/sse-connection.ts';
import { CHANNEL_NAME_REQUIRED } from '../../src/channels/channel-registry.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is checked: the shared check, a value that constructs, and what else it accepts. */
interface Case {
  readonly kind: Kind;
  /** A value the factory or class constructs with. */
  readonly control: unknown;
  /** Fixture labels this option accepts although its kind refuses them. */
  readonly accept?: readonly string[];
}

/** An option that needs no check, and why. */
interface Skip {
  readonly skip: string;
}

type Entry = Case | Skip;

/** Every member of one options interface has an entry, under its own name. */
type Entries<T> = Record<keyof Required<T>, Entry>;

function isSkip(entry: Entry): entry is Skip {
  return 'skip' in entry;
}

/** An optional member: left out is accepted, and so is a member present as `undefined`. */
function optional(kind: Kind, control: unknown, accept: readonly string[] = []): Case {
  return { kind, control, accept: ['undefined', ...accept] };
}

/**
 * Passes every value a kind refuses through `build` and expects a refusal that
 * names the option and repeats neither the fixture marker nor its contents.
 */
function checkOptions(
  subject: string,
  entries: Readonly<Record<string, Entry>>,
  build: (name: string, value: unknown) => void,
): void {
  describe(subject, () => {
    for (const [name, entry] of Object.entries(entries)) {
      if (isSkip(entry)) {
        it(`'${name}' needs no check`, () => {
          expect(entry.skip.length).toBeGreaterThan(0);
        });
        continue;
      }
      const named = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`);
      it(`constructs with '${name}'`, () => {
        expect(() => build(name, entry.control)).not.toThrow();
      });
      const refused = refusedValues(entry.kind, entry.accept).map((value) => ({ name, ...value }));
      it.each(refused)('refuses $label for $name', ({ make }: OddValue) => {
        const value = make();
        // The shared checks inspect a value without taking ownership of its promise.
        if (value instanceof Promise) void value.catch(() => undefined);
        let error: unknown;
        try {
          build(name, value);
        } catch (failure) {
          error = failure;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(named);
        expect((error as Error).message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const options = {
  heartbeatMs: optional('timerMs', 15_000, ['zero']),
  retryMs: optional('timerMs', 3_000, ['zero']),
  scalingNotice: optional('boolean', false),
  diagnostics: {
    skip: 'compileRealtimeDiagnosticsAlias refuses a diagnostics option that is not { enabled: true, alias }',
  },
} satisfies Entries<SsePluginOptions>;

// The plugin refuses when it is called; the exported service refuses the same
// values when it is built directly.
checkOptions('SsePluginOptions (SsePlugin)', options, (name, value) => {
  SsePlugin({ [name]: value } as SsePluginOptions);
});

checkOptions('SsePluginOptions (SseService)', options, (name, value) => {
  new SseService({ [name]: value } as SsePluginOptions, createFakeRuntime());
});

const runtime = createFakeRuntime();

/** The two interval arguments of a directly built connection, each on its own. */
const connection = {
  heartbeatMs: optional('timerMs', 10, ['zero']),
  retryMs: optional('timerMs', 10, ['zero']),
} satisfies Record<'heartbeatMs' | 'retryMs', Entry>;

checkOptions('SseConnection intervals', connection, (name, value) => {
  const ctx = createFakeContext({ runtime });
  new SseConnection(
    ctx,
    runtime,
    name === 'heartbeatMs' ? (value as number) : undefined,
    name === 'retryMs' ? (value as number) : undefined,
    () => undefined,
  );
});

describe('channel names', () => {
  it('refuses a channel name that is blank or not a string, before a channel is created', () => {
    const service = new SseService({}, runtime);
    for (const name of ['', ' \t', ' \n', null, undefined, 7, {}]) {
      expect(() => service.channel(name as string)).toThrow(new TypeError(CHANNEL_NAME_REQUIRED));
      expect(() => service.peek(name as string)).toThrow(new TypeError(CHANNEL_NAME_REQUIRED));
    }
    // Control: a name creates the channel, and peek then finds it.
    expect(service.channel('deploys')).toHaveProperty('name', 'deploys');
    expect(service.channelCount).toBe(0);
    expect(service.peek('deploys')).toBeUndefined();
    service.channel('deploys').add({ isOpen: true, send: () => undefined } as never);
    expect(service.peek('deploys')).toHaveProperty('name', 'deploys');
    expect(service.channelCount).toBe(1);
  });

  it('answers every bad name with the same message', () => {
    const service = new SseService({}, runtime);
    const messages = new Set<string>();
    for (const name of ['', ' \t', ' \n', null, undefined, 7, {}]) {
      try {
        service.channel(name as string);
      } catch (error) {
        messages.add((error as Error).message);
      }
    }
    expect([...messages]).toEqual([CHANNEL_NAME_REQUIRED]);
  });

  it('keeps a name with inner or edge white space that is not blank', () => {
    const service = new SseService({}, runtime);
    expect(service.channel(' board:1 ')).toHaveProperty('name', ' board:1 ');
    expect(service.channelCount).toBe(0);
  });
});

describe('SseConnection intervals', () => {
  it('refuses an interval outside 0 to 2147483647 before the stream is created', () => {
    const signal = new AbortController();
    const ctx = createFakeContext({ signal: signal.signal, runtime });
    expect(() => new SseConnection(ctx, runtime, 1.5, undefined, () => undefined)).toThrow(
      RangeError,
    );
    // Control: nothing of the refused connection reached the request.
    expect(ctx.response.snapshot()).toEqual({ streaming: false, body: null });
    const conn = new SseConnection(ctx, runtime, 10, 0, () => undefined);
    conn.close();
  });

  it('creates no heartbeat timer for 0, and one for a positive interval', () => {
    let created = 0;
    const counting: IRuntimeServices = {
      ...runtime,
      setInterval: (fn, ms) => {
        created++;
        return runtime.setInterval(fn, ms);
      },
    };
    const off = new SseConnection(
      createFakeContext({ runtime: counting }),
      counting,
      0,
      undefined,
      () => undefined,
    );
    off.close();
    expect(created).toBe(0);
    const on = new SseConnection(
      createFakeContext({ runtime: counting }),
      counting,
      60_000,
      undefined,
      () => undefined,
    );
    on.close();
    expect(created).toBe(1);
  });
});

describe('SsePlugin option values', () => {
  it('refuses an interval or a notice switch of the wrong type when the plugin is called', () => {
    expect(() => SsePlugin({ heartbeatMs: null as never })).toThrow(TypeError);
    expect(() => SsePlugin({ heartbeatMs: '60' as never })).toThrow(TypeError);
    expect(() => SsePlugin({ retryMs: 2 ** 31 })).toThrow(RangeError);
    expect(() => SsePlugin({ scalingNotice: 'false' as never })).toThrow(
      new TypeError(
        "sse-plugin: 'scalingNotice' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.",
      ),
    );
    // Control: the defaults, zero, and the largest timer delay all construct.
    for (const value of [
      {},
      { heartbeatMs: 0 },
      { heartbeatMs: 2 ** 31 - 1 },
      { retryMs: 0 },
      { scalingNotice: false },
    ] as const) {
      expect(() => SsePlugin(value)).not.toThrow();
    }
  });

  it('applies the defaults: a 30 000 ms heartbeat, no retry field, the notice on', () => {
    expect(resolveOptions(undefined)).toEqual({
      heartbeatMs: 30_000,
      retryMs: undefined,
      scalingNotice: true,
    });
    expect(resolveOptions({ heartbeatMs: 0, retryMs: 0, scalingNotice: false })).toEqual({
      heartbeatMs: undefined,
      retryMs: 0,
      scalingNotice: false,
    });
  });
});

it('registers the service with the values that the plugin checked', async () => {
  const reads: string[] = [];
  const read = <T>(name: string, value: T): T => (reads.push(name), value);
  const options: SsePluginOptions = {
    get heartbeatMs(): number {
      return read('heartbeatMs', 0);
    },
    get retryMs(): number {
      return read('retryMs', 5000);
    },
  };
  const app = createApplication({ plugins: [RuntimePlugin(), SsePlugin(options)] });
  app.router.get('/events', (ctx) => {
    const connection = app.services.get(CAPABILITIES.SSE).open(ctx);
    connection.close();
    return connection.result;
  });
  await app.start();
  try {
    const response = await app.fetch(new Request('http://localhost/events'));
    expect(await response.text()).toContain('retry: 5000');
    expect(reads).toEqual(['heartbeatMs', 'retryMs']);
  } finally {
    await app.stop();
  }
});

/** Calls that take an options object, given the value in its place. */
const objectReaders: Readonly<Record<string, (value: never) => unknown>> = {
  SsePlugin: (value) => SsePlugin(value),
};

describe.each(Object.keys(objectReaders))('%s: the options object', (name) => {
  it.each(refusedValues('object'))('refuses $label', ({ label, make }) => {
    // Left out means the defaults, where the argument is optional.
    if (label === 'undefined') return;
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => objectReaders[name]!(value)).toThrow(/must be an? /);
  });

  it('accepts a class instance', () => {
    class Empty {}
    expect(() => objectReaders[name]!(new Empty() as never)).not.toThrow();
  });
});
