/**
 * A component whose direct result is a list, and results without a text.
 *
 * A list must read exactly like the same list inside a fragment: each text
 * escaped once, markup kept, nothing between the items.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { html } from 'hono/html';
import { Suspense } from 'hono/jsx';

import type { Component } from '@setu-ts/common';
import { ViewEngine } from '../../src/engines/view-engine.ts';
import { UnresolvedSuspenseError, ViewRenderError } from '../../src/errors.ts';
import { raw } from '../../src/index.ts';

const engine = new ViewEngine();
const TEXT = `Ada & <b title="x">'Lovelace'</b>`;
const ESCAPED =
  'Ada \u0026amp; \u0026lt;b title=\u0026quot;x\u0026quot;\u0026gt;' +
  '\u0026#39;Lovelace\u0026#39;\u0026lt;/b\u0026gt;';

const Item = (props: { readonly name: string }) => <li>{props.name}</li>;
const AsyncItem = async (props: { readonly name: string }) => {
  await Promise.resolve();
  return <li>{props.name}</li>;
};
const AsyncList = async (props: { readonly name: string }) => {
  await Promise.resolve();
  return [<li>{props.name}</li>, props.name];
};

/** Each list with the page it must give; `fragment` lists agree with `<>…</>`. */
const LISTS: ReadonlyArray<{
  readonly name: string;
  readonly list: () => unknown[];
  readonly page: string;
  readonly fragment: boolean;
}> = [
  { name: 'text', list: () => [TEXT], page: ESCAPED, fragment: true },
  {
    name: 'markup beside text',
    list: () => [<b>Name: </b>, TEXT],
    page: `<b>Name: </b>${ESCAPED}`,
    fragment: true,
  },
  {
    name: 'mapped components, without separators',
    list: () => ['a', TEXT].map((name) => <Item name={name} />),
    page: `<li>a</li><li>${ESCAPED}</li>`,
    fragment: true,
  },
  {
    name: 'nested lists',
    list: () => [[TEXT, [TEXT]], [[<i>x</i>]]],
    page: `${ESCAPED}${ESCAPED}<i>x</i>`,
    fragment: true,
  },
  {
    name: 'a fragment holding text and a list',
    list: () => [
      <>
        {TEXT}
        {[TEXT]}
      </>,
      TEXT,
    ],
    page: ESCAPED.repeat(3),
    fragment: true,
  },
  {
    name: 'async components',
    list: () => [<AsyncItem name={TEXT} />, <AsyncList name={TEXT} />, TEXT],
    page: `<li>${ESCAPED}</li><li>${ESCAPED}</li>${ESCAPED}${ESCAPED}`,
    fragment: true,
  },
  {
    name: 'promises of text and of markup',
    list: () => [Promise.resolve(TEXT), Promise.resolve(<i>x</i>)],
    page: `${ESCAPED}<i>x</i>`,
    fragment: true,
  },
  {
    name: 'a promise of a list',
    list: () => [Promise.resolve([TEXT, <i>x</i>])],
    page: `${ESCAPED}<i>x</i>`,
    fragment: false,
  },
  {
    name: 'html templates and raw()',
    list: () => [html`<p>${TEXT}</p>`, raw('<hr>'), html`<p>${Promise.resolve(TEXT)}</p>`],
    page: `<p>${ESCAPED}</p><hr><p>${ESCAPED}</p>`,
    fragment: true,
  },
  {
    name: 'numbers and the render-nothing values',
    list: () => [0, null, undefined, true, false, '', 7],
    page: '07',
    fragment: true,
  },
  { name: 'no items', list: () => [], page: '', fragment: true },
  { name: 'a String object', list: () => [new String(TEXT)], page: ESCAPED, fragment: false },
];

describe('a component that returns a list', () => {
  for (const { name, list, page, fragment } of LISTS) {
    it(`renders ${name} with its text escaped once`, async () => {
      expect(await engine.render(() => list(), undefined)).toBe(page);
      expect(await engine.render(() => Promise.resolve(list()), undefined)).toBe(page);
      if (fragment) {
        const InFragment = () => <>{list()}</>;
        expect(await engine.render(InFragment, undefined)).toBe(page);
      }
    });
  }

  it('still refuses a pending <Suspense> boundary among the items', async () => {
    const Page: Component<undefined> = () => [
      'before',
      <Suspense fallback={<p>wait</p>}>
        <AsyncItem name="a" />
      </Suspense>,
    ];
    await expect(engine.render(Page, undefined)).rejects.toThrow(UnresolvedSuspenseError);
  });

  it('refuses a pending <Suspense> boundary inside an html template of the list', async () => {
    const Page: Component<undefined> = () => [
      html`<p>${(
        <Suspense fallback="wait">
          <AsyncItem name="late" />
        </Suspense>
      )}</p>`,
    ];
    await expect(engine.render(Page, undefined)).rejects.toThrow(UnresolvedSuspenseError);
  });

  it('refuses a list that contains itself, and renders one list used twice', async () => {
    const loop: unknown[] = ['a'];
    loop.push([loop]);
    await expect(engine.render((() => loop) as Component<undefined>, undefined)).rejects.toThrow(
      'returned a list that contains itself',
    );
    const twice = ['a'];
    expect(await engine.render((() => [twice, [twice]]) as Component<undefined>, undefined)).toBe(
      'aa',
    );
  });

  it('reports a rejected item while an earlier one is still pending', async () => {
    const Page: Component<undefined> = () => [
      new Promise((resolve) => setTimeout(() => resolve('late'), 20)),
      Promise.reject(new Error('no such user')),
    ];
    const error = await engine.render(Page, undefined).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ViewRenderError);
    expect((error as ViewRenderError).cause).toEqual(new Error('no such user'));
  });
});

describe('a result without a text', () => {
  const VALUES: ReadonlyArray<readonly [string, unknown]> = [
    ['a plain object', { name: 'Ada' }],
    ['an object without a prototype', Object.create(null)],
    ['a Map', new Map([['a', 1]])],
    ['a function', () => 'text'],
  ];
  for (const [name, value] of VALUES) {
    it(`refuses ${name}, directly and in a list`, async () => {
      const Page: Component<undefined> = () => value;
      const Listed: Component<undefined> = () => ['before', value];
      await expect(engine.render(Page, undefined)).rejects.toThrow(
        /^View component Page returned an? .*Return markup, text, a list/,
      );
      await expect(engine.render(Listed, undefined)).rejects.toThrow(ViewRenderError);
    });
  }

  it('keeps an object that writes its own text', async () => {
    expect(await engine.render(() => new URL('https://setu-ts.dev/'), undefined)).toBe(
      'https://setu-ts.dev/',
    );
  });
});
