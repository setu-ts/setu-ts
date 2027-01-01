import { expect, it } from 'vitest';
import { buildFullStackPlugins, createFullStackApp } from '../../src/index.ts';

it('refuses a misspelt name of any tier and leaves out OpenAPI for false', () => {
  for (const name of ['chache', 'mesaging', 'databse']) {
    expect(() => createFullStackApp({ [name]: {} } as never)).toThrow(
      `'${name}' is not an option of the starter`,
    );
  }
  const names = buildFullStackPlugins({ cache: {}, openapi: false }).map((plugin) => plugin.name);
  expect(names).toContain('cache-plugin');
  expect(names).not.toContain('openapi-plugin');
});

it.each(['x', 1, true, []])('refuses %j in place of the options', (options) => {
  expect(() => createFullStackApp(options as never)).toThrow(
    /full-stack-starter: 'options' must be/,
  );
});
