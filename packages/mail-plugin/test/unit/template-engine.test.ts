import { describe, expect, it } from 'vitest';

import type { Component, IViewEngine } from '@setu-ts/common';

import { escapeHtml, TemplateEngine } from '../../src/templates/template-engine.ts';

describe('escapeHtml', () => {
  it('escapes the five HTML-significant characters as literal entities', () => {
    expect(escapeHtml(`Tom & Jerry <b>"quote"</b> 'x'`)).toBe(
      'Tom &amp; Jerry &lt;b&gt;&quot;quote&quot;&lt;/b&gt; &#39;x&#39;',
    );
  });

  it('leaves a safe string unchanged', () => {
    expect(escapeHtml('plain text 123')).toBe('plain text 123');
  });
});

describe('TemplateEngine', () => {
  it('reports whether a template is registered', () => {
    const engine = new TemplateEngine({ welcome: { text: 'hi' } });
    expect(engine.has('welcome')).toBe(true);
    expect(engine.has('missing')).toBe(false);
  });

  it('renders both bodies, escaping only the html body', async () => {
    const engine = new TemplateEngine({
      welcome: {
        html: '<h1>Hello {{ name }}</h1>',
        text: 'Hello {{ name }}',
      },
    });
    const out = await engine.render('welcome', { name: 'A & B' });
    // The interpolated value is HTML-escaped in the html body ...
    expect(out.html).toBe('<h1>Hello A &amp; B</h1>');
    // ... and raw in the text body.
    expect(out.text).toBe('Hello A & B');
  });

  it('tolerates surrounding whitespace in a placeholder', async () => {
    const engine = new TemplateEngine({ t: { text: 'v={{   value  }}' } });
    expect((await engine.render('t', { value: 42 })).text).toBe('v=42');
  });

  it('returns only the bodies the template defines', async () => {
    const engine = new TemplateEngine({ t: { text: 'only text' } });
    const out = await engine.render('t', {});
    expect(out.text).toBe('only text');
    expect(out.html).toBeUndefined();
  });

  it('rejects (never throws synchronously) on an unknown template', async () => {
    const engine = new TemplateEngine();
    // Observed through `.catch` on purpose: a method typed `Promise` that threw
    // synchronously would bypass this handler (the M52b class).
    let caught: unknown;
    await engine.render('nope', {}).catch((e: unknown) => {
      caught = e;
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('Unknown mail template: nope');
  });

  it('rejects when a placeholder variable is absent from data', async () => {
    const engine = new TemplateEngine({ t: { text: 'Hi {{ name }}' } });
    await expect(engine.render('t', {})).rejects.toThrow(
      'Unknown template variable "name" in template "t"',
    );
  });

  it('refuses an explicit undefined value like an absent one', async () => {
    const engine = new TemplateEngine({ t: { text: 'v={{ value }}' } });
    await expect(engine.render('t', { value: undefined })).rejects.toThrow(
      'Unknown template variable "value" in template "t"',
    );
  });

  it('walks a dotted path when data has no literal key for it', async () => {
    const engine = new TemplateEngine({ t: { text: 'Hi {{ user.name }} ({{ user.id }})' } });
    expect((await engine.render('t', { user: { name: 'Ada', id: 7 } })).text).toBe('Hi Ada (7)');
  });

  it('reads the literal dotted key when data has it, ahead of the path', async () => {
    const engine = new TemplateEngine({ t: { text: '{{ user.name }}' } });
    expect(
      (await engine.render('t', { 'user.name': 'literal', user: { name: 'nested' } })).text,
    ).toBe('literal');
  });

  it('names the whole key when a path step is missing or null', async () => {
    const engine = new TemplateEngine({ t: { text: '{{ user.name }}' } });
    for (const data of [{}, { user: {} }, { user: null }, { user: { name: null } }]) {
      await expect(engine.render('t', data)).rejects.toThrow(
        'Unknown template variable "user.name" in template "t"',
      );
    }
  });

  it('reads the getters of a class instance, on a plain key and a path step', async () => {
    class Order {
      constructor(private readonly cents: number) {}
      get total(): string {
        return (this.cents / 100).toFixed(2);
      }
    }
    const order = new Order(1250);
    const engine = new TemplateEngine({ t: { text: '{{ total }} {{ order.total }}' } });
    const data = Object.assign(Object.create(Order.prototype), { cents: 300, order });
    expect((await engine.render('t', data)).text).toBe('3.00 12.50');
  });

  it('never reads prototype members, on a plain key or a path step', async () => {
    const engine = new TemplateEngine({
      t: { text: '{{ constructor }} {{ __proto__ }} {{ toString }} {{ user.constructor }}' },
    });
    await expect(engine.render('t', {})).rejects.toThrow(
      'Unknown template variable "constructor" in template "t"',
    );
    const stepEngine = new TemplateEngine({ t: { text: '{{ user.constructor }}' } });
    await expect(stepEngine.render('t', { user: {} })).rejects.toThrow(
      'Unknown template variable "user.constructor" in template "t"',
    );
    const engine2 = new TemplateEngine({ t: { text: '{{ user.__proto__ }}' } });
    await expect(engine2.render('t', { user: {} })).rejects.toThrow(
      'Unknown template variable "user.__proto__" in template "t"',
    );
  });

  it('refuses a method, an own one or one the class of the value has', async () => {
    const engine = new TemplateEngine({
      own: { text: '{{ run }}' },
      list: { text: '{{ items.map }}' },
    });
    await expect(engine.render('own', { run: () => 'x' })).rejects.toThrow('variable "run"');
    await expect(engine.render('list', { items: [1] })).rejects.toThrow('variable "items.map"');
  });

  it('renders a subject, unescaped, with the same placeholder rules', async () => {
    const engine = new TemplateEngine({
      t: { text: 'Hi {{ user.name }}', subject: 'Hello {{ user.name }} & <friends>' },
    });
    const out = await engine.render('t', { user: { name: 'A & B' } });
    expect(out.text).toBe('Hi A & B');
    expect(out.subject).toBe('Hello A & B & <friends>');
    await expect(engine.render('t', {})).rejects.toThrow(
      'Unknown template variable "user.name" in template "t"',
    );
  });

  it('omits subject when the template defines none', async () => {
    const engine = new TemplateEngine({ t: { text: 'x' } });
    expect('subject' in (await engine.render('t', {}))).toBe(false);
  });
});

/** Records every render and answers a fixed string, sync or async by option. */
function fakeViewEngine(async = false): IViewEngine & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    render<P>(component: Component<P>, props: P): string | Promise<string> {
      calls.push([component, props]);
      const out = String(component(props));
      return async ? Promise.resolve(out) : out;
    },
  };
}

interface GreetingProps {
  readonly name: string;
}
const Greeting: Component<GreetingProps> = (p) => `<p>${p.name}</p>`;
const GreetingText: Component<GreetingProps> = (p) => `Hi ${p.name}`;

describe('TemplateEngine — component arm (M102)', () => {
  it('renders view into html and text into text through the ONE view engine', async () => {
    const view = fakeViewEngine();
    const engine = new TemplateEngine({ welcome: { view: Greeting, text: GreetingText } }, view);
    const out = await engine.render('welcome', { name: 'Ada' });
    expect(out).toEqual({ html: '<p>Ada</p>', text: 'Hi Ada' });
    // Both components were handed `data` verbatim as their props.
    expect(view.calls).toEqual([
      [Greeting, { name: 'Ada' }],
      [GreetingText, { name: 'Ada' }],
    ]);
  });

  it('omits text when the template defines no text component', async () => {
    const engine = new TemplateEngine({ welcome: { view: Greeting } }, fakeViewEngine());
    const out = await engine.render('welcome', { name: 'Ada' });
    expect(out.html).toBe('<p>Ada</p>');
    expect('text' in out).toBe(false);
  });

  it('awaits an asynchronous engine so a body is never "[object Promise]"', async () => {
    const engine = new TemplateEngine(
      { welcome: { view: Greeting, text: GreetingText } },
      fakeViewEngine(true),
    );
    const out = await engine.render('welcome', { name: 'Ada' });
    expect(typeof out.html).toBe('string');
    expect(out.html).toBe('<p>Ada</p>');
    expect(out.text).toBe('Hi Ada');
  });

  it('performs NO missing-key check: an absent prop renders as undefined, never throws', async () => {
    // §3.4 — the asymmetry with the string arm is deliberate and pinned.
    const engine = new TemplateEngine({ welcome: { view: Greeting } }, fakeViewEngine());
    const out = await engine.render('welcome', {});
    expect(out.html).toBe('<p>undefined</p>');
  });

  it('serves string and component templates side by side from one registry', async () => {
    const engine = new TemplateEngine(
      { plain: { text: 'Hi {{ name }}' }, fancy: { view: Greeting } },
      fakeViewEngine(),
    );
    expect((await engine.render('plain', { name: 'Ada' })).text).toBe('Hi Ada');
    expect((await engine.render('fancy', { name: 'Ada' })).html).toBe('<p>Ada</p>');
    expect(engine.has('fancy')).toBe(true);
  });

  it('refuses at CONSTRUCTION a component template with no view engine, naming both remedies', () => {
    expect(() => new TemplateEngine({ plain: { text: 'x' }, welcome: { view: Greeting } })).toThrow(
      'Mail template "welcome" is a view component, but no CAPABILITIES.VIEW provider is ' +
        'registered. Register ViewPlugin from @setu-ts/view-plugin (or any other provider of ' +
        'CAPABILITIES.VIEW) so the body can be rendered, or remove the component templates.',
    );
  });

  it('constructs with no view engine when every template is a string template', () => {
    expect(() => new TemplateEngine({ plain: { text: 'x', html: '<b>x</b>' } })).not.toThrow();
  });

  it('interpolates a component template subject like a string template, unescaped', async () => {
    const engine = new TemplateEngine(
      { welcome: { view: Greeting, subject: 'Hi {{ user.name }} & bye' } },
      fakeViewEngine(),
    );
    const out = await engine.render('welcome', { user: { name: 'A & B' } });
    expect(out.html).toBe('<p>undefined</p>');
    expect(out.subject).toBe('Hi A & B & bye');
    await expect(engine.render('welcome', {})).rejects.toThrow(
      'Unknown template variable "user.name" in template "welcome"',
    );
  });

  it('propagates a component that throws, unwrapped, as a rejection', async () => {
    const boom = new Error('component exploded');
    const Throwing: Component<GreetingProps> = () => {
      throw boom;
    };
    const engine = new TemplateEngine({ welcome: { view: Throwing } }, fakeViewEngine());
    let caught: unknown;
    await engine.render('welcome', { name: 'Ada' }).catch((e: unknown) => {
      caught = e;
    });
    expect(caught).toBe(boom);
  });
});
