import { expect, it } from 'vitest';
import { buildMicroservicePlugins, createMicroserviceApp } from '../../src/index.ts';

it('refuses a misspelt name of either tier and takes its own', () => {
  for (const name of ['mesaging', 'databse']) {
    expect(() => createMicroserviceApp({ [name]: {} } as never)).toThrow(
      `'${name}' is not an option of the starter`,
    );
  }
  const names = buildMicroservicePlugins({ messaging: {}, queue: {}, openapi: false }).map(
    (plugin) => plugin.name,
  );
  expect(names).toContain('messaging-plugin');
  expect(names).not.toContain('openapi-plugin');
});

it.each(['x', 1, true, []])('refuses %j in place of the options', (options) => {
  expect(() => createMicroserviceApp(options as never)).toThrow(
    /microservice-starter: 'options' must be/,
  );
});
