/** Two declared handlers for one type, and what a behavior learns about a request. */
import { describe, expect, it } from 'vitest';
import type { ICqrsFacade, IPipelineBehavior } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { CommandBus } from '../../src/bus/command-bus.ts';
import type { QueryBus } from '../../src/bus/query-bus.ts';
import { CqrsPlugin } from '../../src/index.ts';

class CreateUser {
  handle(): string {
    return 'first';
  }
}
class CreateUserAgain {
  handle(): string {
    return 'second';
  }
}
function buildCreateUser(): CreateUser {
  return new CreateUser();
}

describe('CqrsPlugin with two handlers for one type', () => {
  it.each([
    ['commandHandlers', 'command'],
    ['queryHandlers', 'query'],
  ] as const)('refuses two %s entries and names both', (option, kind) => {
    const between = { type: 'other', handler: { handle: () => 'other' } };
    expect(() =>
      CqrsPlugin({
        [option]: [
          { type: 'create-user', handler: new CreateUser() },
          between,
          { type: 'create-user', handler: new CreateUserAgain() },
        ],
      }),
    ).toThrow(
      `cqrs-plugin: ${option}[0] (CreateUser) and ${option}[2] (CreateUserAgain) both handle the ` +
        `${kind} "create-user". A ${kind} has one handler: remove one of them, or give it another type.`,
    );
  });

  it('counts factories, and leaves out a name that says nothing', () => {
    const bare = Object.assign(Object.create(null) as object, { handle: () => 'x' });
    expect(() =>
      CqrsPlugin({
        commandHandlers: [
          { type: 'a', handler: buildCreateUser },
          { type: 'a', handler: { handle: () => 'x' } },
        ],
      }),
    ).toThrow('commandHandlers[0] (buildCreateUser) and commandHandlers[1] both handle');
    expect(() =>
      CqrsPlugin({
        commandHandlers: [
          { type: 'a', handler: () => new CreateUser() },
          { type: 'a', handler: bare as CreateUser },
        ],
      }),
    ).toThrow('commandHandlers[0] and commandHandlers[1] both handle');
  });

  it('tells which declared entry handles a type, and nothing for one registered in code', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CqrsPlugin({
          commandHandlers: [{ type: 'user', handler: new CreateUser() }],
          queryHandlers: [{ type: 'user', handler: () => new CreateUserAgain() }],
        }),
      ],
    });
    await app.start();
    try {
      const { commandBus, queryBus } = app.services.get<ICqrsFacade>(CAPABILITIES.CQRS);
      commandBus.register('code', new CreateUser());
      expect((commandBus as CommandBus).declaredBy('user')).toBe('commandHandlers[0] (CreateUser)');
      expect((queryBus as QueryBus).declaredBy('user')).toBe('queryHandlers[0]');
      expect((commandBus as CommandBus).declaredBy('code')).toBeUndefined();
      expect((queryBus as QueryBus).declaredBy('code')).toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it('accepts one name for a command and a query, tells a behavior which one runs, and lets code replace', async () => {
    const seen: string[] = [];
    const behavior: IPipelineBehavior = {
      handle: (request, next, kind) => {
        seen.push(`${kind} ${request.type}`);
        return next();
      },
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CqrsPlugin({
          behaviors: [behavior],
          commandHandlers: [{ type: 'user', handler: new CreateUser() }],
          queryHandlers: [{ type: 'user', handler: new CreateUserAgain() }],
        }),
      ],
    });
    await app.start();
    try {
      const { commandBus, queryBus } = app.services.get<ICqrsFacade>(CAPABILITIES.CQRS);
      const request = { type: 'user', data: null };
      expect(await commandBus.execute(request)).toBe('first');
      expect(await queryBus.execute(request)).toBe('second');
      commandBus.register('user', { handle: () => 'replaced' });
      expect(await commandBus.execute(request)).toBe('replaced');
      expect(seen).toEqual(['command user', 'query user', 'command user']);
    } finally {
      await app.stop();
    }
  });

  it('runs the handler once for each next() of a behavior that tries again', async () => {
    let runs = 0;
    const retry: IPipelineBehavior = { handle: (_request, next) => next().catch(() => next()) };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CqrsPlugin({
          behaviors: [retry],
          commandHandlers: [
            {
              type: 'pay',
              handler: {
                handle: () => {
                  runs += 1;
                  if (runs === 1) throw new Error('busy');
                  return 'paid';
                },
              },
            },
          ],
        }),
      ],
    });
    await app.start();
    try {
      const { commandBus } = app.services.get<ICqrsFacade>(CAPABILITIES.CQRS);
      expect(await commandBus.execute({ type: 'pay', data: null })).toBe('paid');
      expect(runs).toBe(2);
    } finally {
      await app.stop();
    }
  });
});
