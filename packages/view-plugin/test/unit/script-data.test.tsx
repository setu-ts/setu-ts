/**
 * `scriptData()` — a value written into a `<script>` element.
 *
 * @module
 */
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';
import { html } from 'hono/html';

import { ViewEngine } from '../../src/engines/view-engine.ts';
import { scriptData } from '../../src/index.ts';

const engine = new ViewEngine();
const VALUES: readonly unknown[] = [
  { name: `Ada & "Grace" 'x' </script><!-- <script> ]]>`, tags: ['<', '\u2028\u2029', '\\u003c'] },
  [1, null, true],
  'text',
  0,
  null,
];

describe('scriptData', () => {
  for (const value of VALUES) {
    it(`gives the script the same value: ${JSON.stringify(value)}`, async () => {
      const Tagged = () => html`<script>data = ${scriptData(value)}</script>`;
      const Jsx = () => <script>data = {scriptData(value)}</script>;
      for (const component of [Tagged, Jsx]) {
        const page = await engine.render(component, undefined);
        const content = page.slice('<script>'.length, -'</script>'.length);
        expect(page).toBe(`<script>${content}</script>`);
        expect(content).not.toMatch(/[<>&\u2028\u2029]/);
        const scope: { data?: unknown } = {};
        runInNewContext(content, scope);
        expect(JSON.stringify(scope.data)).toBe(JSON.stringify(value));
        expect(JSON.parse(content.slice('data = '.length))).toEqual(value);
      }
    });
  }

  it('refuses a member named __proto__, which a script reads as something else', () => {
    const value: unknown = JSON.parse('{"list":[{"__proto__":{"a":1}}]}');
    expect(() => scriptData(value)).toThrow("a member named '__proto__'");
  });

  for (const [name, value] of [
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
  ] as const) {
    it(`refuses ${name} by name`, () => {
      expect(() => scriptData(value)).toThrow(/scriptData\(\) needs a value with a JSON form/);
    });
  }
});
