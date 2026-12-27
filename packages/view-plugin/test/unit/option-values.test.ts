/**
 * Option values of the view plugin: every member of every options interface,
 * checked with the shared fixture of odd values, then the `engine` option at
 * the surface an application uses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createTestApp, inject } from '@setu-ts/testing';
import type { IKernelApplication } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { Component, IRequestContext, IViewEngine } from '@setu-ts/common';
import type { OptionChecks } from '@setu-ts/common';
import { html } from 'hono/html';

import type { ViewPluginOptions } from '../../src/plugin/options.ts';
import { ViewPlugin } from '../../src/plugin/view-plugin.ts';
import { renderView } from '../../src/render/render-view.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is checked: the shared check, a value that constructs, and what else it accepts. */
interface Case {
  readonly kind: Kind;
  /** A value the plugin constructs with. */
  readonly control: unknown;
  /** Fixture labels this option accepts although its kind refuses them. */
  readonly accept?: readonly string[];
}

/** An option that needs no check, and why. */
interface Skip {
  readonly skip: string;
}

type Entry = Case | Skip;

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

/** The default arm, where `engine` is left out or one of the two built-in names. */
const builtIn = {
  engine: optional('oneOf', 'hono-html'),
} satisfies Record<keyof Required<ViewPluginOptions>, Entry>;

checkOptions('ViewPluginOptions', builtIn, (name, value) => {
  ViewPlugin({ [name]: value } as ViewPluginOptions);
});

type CustomArm = Extract<ViewPluginOptions, { readonly engine: 'custom' }>;

/**
 * The `'custom'` arm. Its `view` is the application's own engine; the one
 * member the plugin reads, `render`, must be a function.
 */
const customArm = {
  engine: optional('oneOf', 'custom'),
  view: { kind: 'func', control: () => Promise.resolve('') },
} satisfies Record<keyof Required<CustomArm>, Entry>;

checkOptions("ViewPluginOptions with engine: 'custom'", customArm, (name, value) => {
  const options: Record<string, unknown> = {
    engine: 'custom',
    view: { render: () => Promise.resolve('') },
  };
  if (name === 'view') options['view'] = { render: value };
  else options[name] = value;
  ViewPlugin(options as ViewPluginOptions);
});

interface PageProps {
  readonly title: string;
}

const Page = (props: PageProps) => html`<h1>${props.title}</h1>`;

/** A started application with the given view plugin, serving one rendered route. */
async function renderWith(options?: ViewPluginOptions): Promise<IKernelApplication> {
  const app = await createTestApp({ plugins: [RuntimePlugin(), ViewPlugin(options)] });
  app.router.get('/page', (ctx: IRequestContext) => renderView(ctx, Page, { title: 'Users' }));
  return app;
}

/** Reads the one rendered route. */
async function page(app: IKernelApplication): Promise<{ status: number; body: string | null }> {
  const response = await inject(app, { method: 'GET', url: '/page' });
  return { status: response.statusCode, body: response.body };
}

describe('ViewPlugin engine', () => {
  it('constructs with each of the three names and with no engine', () => {
    for (const options of [
      {},
      { engine: 'hono-jsx' },
      { engine: 'hono-html' },
      { engine: 'custom', view: { render: () => Promise.resolve('') } },
    ] as const) {
      expect(() => ViewPlugin(options)).not.toThrow();
    }
  });

  it("refuses an engine that is not 'hono-jsx', 'hono-html' or 'custom'", () => {
    expect(() => ViewPlugin({ engine: 'handlebars' as never })).toThrow(
      new TypeError(
        "view-plugin: 'engine' must be one of 'hono-jsx', 'hono-html', 'custom'; received a string. " +
          'Use one of the listed words.',
      ),
    );
  });

  it("renders through the documented default engine, 'hono-jsx'", async () => {
    const app = await renderWith();
    try {
      expect(await page(app)).toEqual({ status: 200, body: '<h1>Users</h1>' });
    } finally {
      await app.stop();
    }
  });

  it("renders with the non-default 'hono-html' engine", async () => {
    const app = await renderWith({ engine: 'hono-html' });
    try {
      expect(await page(app)).toEqual({ status: 200, body: '<h1>Users</h1>' });
    } finally {
      await app.stop();
    }
  });

  it("registers the application's own engine under the 'custom' arm", async () => {
    const app = await renderWith({
      engine: 'custom',
      view: { render: (component, props) => Promise.resolve(`own:${String(component(props))}`) },
    });
    try {
      expect(await page(app)).toEqual({ status: 200, body: 'own:<h1>Users</h1>' });
    } finally {
      await app.stop();
    }
  });

  it('calls render on the supplied engine, so a method that reads `this` keeps working', async () => {
    class PrefixEngine implements IViewEngine {
      readonly prefix = 'class:';
      render<P>(component: Component<P>, props: P): Promise<string> {
        return Promise.resolve(`${this.prefix}${String(component(props))}`);
      }
    }
    const app = await renderWith({ engine: 'custom', view: new PrefixEngine() });
    try {
      expect(await page(app)).toEqual({ status: 200, body: 'class:<h1>Users</h1>' });
    } finally {
      await app.stop();
    }
  });

  it("refuses engine 'custom' without an engine whose render is a function", () => {
    for (const view of [undefined, null, 'engine', 7, [], {}, { render: 'html' }]) {
      expect(() => ViewPlugin({ engine: 'custom', view } as never)).toThrow(
        expect.objectContaining({
          name: 'TypeError',
          message: expect.stringContaining("view-plugin: 'view.render' must be a function"),
        }),
      );
    }
    // Control: an engine object whose render is a function constructs.
    expect(() =>
      ViewPlugin({ engine: 'custom', view: { render: () => Promise.resolve('') } }),
    ).not.toThrow();
  });
});

/** Calls that take an options object, given the value in its place. */
const objectReaders: Readonly<Record<string, (value: never) => unknown>> = {
  ViewPlugin: (value) => ViewPlugin(value),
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
