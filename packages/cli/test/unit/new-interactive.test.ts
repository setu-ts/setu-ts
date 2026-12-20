import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/args.ts';
import { resolveNewChoices } from '../../src/commands/new-interactive.ts';
import type { PromptChoice, Prompter } from '../../src/prompt.ts';
import { BROKERS, listBrokers, listQueues } from '../../src/workspace/transport.ts';

/**
 * A scripted prompter: records every question in order and answers each from a
 * queue, exactly the way the plan's question-sequence table drives it.
 */
function scripted(answers: readonly (string | undefined)[]) {
  const questions: string[] = [];
  const queue = [...answers];
  const prompter: Prompter = {
    select(question: string, _choices: readonly PromptChoice[]) {
      questions.push(question);
      const answer = queue.shift();
      return Promise.resolve(
        answer === undefined
          ? { kind: 'unavailable' as const }
          : { kind: 'answer' as const, value: answer },
      );
    },
  };
  return { prompter, questions };
}

async function resolve(argv: readonly string[], answers: readonly (string | undefined)[]) {
  const { prompter, questions } = scripted(answers);
  const result = await resolveNewChoices(parseArgs(argv), prompter, () => {});
  if (result.kind !== 'resolved') throw new Error(`unexpected ${result.kind}`);
  return { args: result.args, questions };
}

/**
 * Records the CHOICES each question offered, not just the question text.
 *
 * The scripted fake above discards them, which is why a prompt could offer a
 * value the command then refuses without any test noticing.
 */
async function offered(argv: readonly string[], answers: readonly (string | undefined)[]) {
  const menus = new Map<string, readonly string[]>();
  const queue = [...answers];
  const prompter: Prompter = {
    select(question: string, choices: readonly PromptChoice[]) {
      menus.set(
        question,
        choices.map((choice) => choice.value),
      );
      const answer = queue.shift();
      return Promise.resolve(
        answer === undefined
          ? { kind: 'unavailable' as const }
          : { kind: 'answer' as const, value: answer },
      );
    },
  };
  await resolveNewChoices(parseArgs(argv), prompter, () => {});
  return menus;
}

describe('resolveNewChoices', () => {
  it('echoes an answer the prompter did not show, and not one it did', async () => {
    for (const shown of [false, true]) {
      const lines: string[] = [];
      const prompter: Prompter = {
        select: (_question, choices) =>
          Promise.resolve({
            kind: 'answer' as const,
            value: choices[0]!.value,
            ...(shown ? { shown: true as const } : {}),
          }),
      };
      await resolveNewChoices(parseArgs(['new', 'app']), prompter, (line) => lines.push(line));
      const echoes = lines.filter((line) => /^(Runtime|Template)\? /.test(line));
      expect(echoes.length > 0).toBe(!shown);
    }
  });

  it('returns the input unchanged when no prompter is supplied', async () => {
    const args = parseArgs(['svc']);
    expect(await resolveNewChoices(args, undefined, () => {})).toEqual({ kind: 'resolved', args });
  });

  it('asks runtime, template, style, broker, queue and logger for a bare standalone scaffold', async () => {
    const { args, questions } = await resolve(
      ['svc'],
      ['deno', 'microservice', 'functional', 'redis', 'redis'],
    );
    expect(questions).toEqual([
      'Runtime?',
      'Template?',
      'Code style?',
      'Message broker?',
      'Job queue?',
      'Redis client?',
      'Logger?',
    ]);
    expect(args.flags['runtime']).toBe('deno');
    expect(args.flags['template']).toBe('microservice');
    expect(args.flags['style']).toBe('functional');
    expect(args.flags['broker']).toBe('redis');
    expect(args.flags['queue']).toBe('redis');
  });

  // A workspace cannot be hosted on Cloudflare Workers, and `planWorkspace`
  // refuses that pairing with exit 2 — so offering it here dead-ends the whole
  // session AFTER every question has been answered. The milestone's own stated
  // invariant is that a question whose answer would be refused is never asked;
  // it held for broker and queue and not for the very first question.
  it('never offers a runtime a workspace cannot be hosted on', async () => {
    const menus = await offered(['acme', '--workspace'], ['deno', 'memory']);
    expect(menus.get('Runtime?')).toEqual(['node', 'deno', 'bun']);
  });

  it('still offers every runtime to a standalone project', async () => {
    const menus = await offered(['svc'], ['deno', 'minimal']);
    expect(menus.get('Runtime?')).toEqual(['node', 'deno', 'bun', 'cloudflare-workers']);
  });

  it('asks runtime and broker only for a workspace', async () => {
    const { args, questions } = await resolve(['mono', '--workspace'], ['deno', 'rabbitmq']);
    expect(questions).toEqual(['Runtime?', 'Which broker should the workspace members share?']);
    expect(args.flags['broker']).toBe('rabbitmq');
    expect(args.flags['queue']).toBeUndefined();
  });

  it('asks nothing when every flag is already supplied', async () => {
    const { questions } = await resolve(
      [
        'svc',
        '--runtime',
        'deno',
        '--template',
        'microservice',
        '--style',
        'functional',
        '--broker',
        'memory',
        '--queue',
        'memory',
        '--logger',
        'pino',
      ],
      [],
    );
    expect(questions).toEqual([]);
  });

  it('skips the broker and queue questions for a template with no messaging wiring', async () => {
    const { args, questions } = await resolve(['svc'], ['deno', 'rest', 'functional']);
    expect(questions).toEqual(['Runtime?', 'Template?', 'Code style?', 'Logger?']);
    expect(args.flags['broker']).toBeUndefined();
  });

  it('skips the broker and queue questions on Cloudflare Workers', async () => {
    // The Workers swap has already removed the wirings a broker arm would
    // rewrite — the same fact the command's refusal names.
    const { args, questions } = await resolve(
      ['svc', '--template', 'microservice'],
      ['cloudflare-workers', 'functional'],
    );
    expect(questions).toEqual(['Runtime?', 'Code style?']);
    expect(args.flags['logger']).toBe('console');
  });

  it('leaves later flags absent but still asked when one answer is EOF', async () => {
    const { args, questions } = await resolve(
      ['svc'],
      [undefined, 'microservice', 'functional', 'redis'],
    );
    expect(questions).toEqual([
      'Runtime?',
      'Template?',
      'Code style?',
      'Message broker?',
      'Job queue?',
      'Redis client?',
      'Logger?',
    ]);
    expect(args.flags['runtime']).toBeUndefined();
    expect(args.flags['broker']).toBe('redis');
    expect(args.flags['queue']).toBeUndefined();
  });

  it('skips the style question for a template without a class-based variant', async () => {
    // full-stack composes through a starter and has no controller or ingress
    // seam, so it has no style axis at all.
    const { questions } = await resolve(['svc'], ['deno', 'full-stack']);
    expect(questions).toEqual([
      'Runtime?',
      'Template?',
      'Message broker?',
      'Job queue?',
      'Logger?',
    ]);
  });

  it('skips the style question when --style was supplied on the command line', async () => {
    const { args, questions } = await resolve(
      ['svc', '--template', 'rest', '--style', 'class-based'],
      ['deno'],
    );
    expect(questions).toEqual(['Runtime?', 'Logger?']);
    expect(args.flags['style']).toBe('class-based');
  });

  it('asks the style question for rest and microservice, with functional first', async () => {
    const menus = await offered(['svc', '--template', 'rest'], ['deno', 'class-based']);
    expect(menus.get('Code style?')).toEqual(['functional', 'class-based']);
    const microservice = await offered(
      ['svc', '--template', 'microservice'],
      ['deno', 'class-based'],
    );
    expect(microservice.get('Code style?')).toEqual(['functional', 'class-based']);
  });

  it('asks the broker and queue questions for microservice in class-based style', async () => {
    // The styled host still registers the messaging and queue wirings, so the
    // same predicate that refuses them elsewhere lets them through here.
    const { args, questions } = await resolve(
      ['svc', '--template', 'microservice', '--style', 'class-based'],
      ['deno', 'redis', 'redis'],
    );
    expect(questions).toEqual([
      'Runtime?',
      'Message broker?',
      'Job queue?',
      'Redis client?',
      'Logger?',
    ]);
    expect(args.flags['broker']).toBe('redis');
    expect(args.flags['queue']).toBe('redis');
  });

  it('skips the broker and queue questions for an unknown template name', async () => {
    // The pipeline refuses the name below with its own message; prompting a
    // question whose every answer would be refused helps nobody.
    const { args, questions } = await resolve(['svc'], ['deno', 'nope']);
    expect(questions).toEqual(['Runtime?', 'Template?']);
    expect(args.flags['broker']).toBeUndefined();
  });

  it('skips an already-supplied workspace broker', async () => {
    const { questions } = await resolve(['mono', '--workspace', '--broker', 'rabbitmq'], ['bun']);
    expect(questions).toEqual(['Runtime?']);
  });

  it('asks everything and sets nothing when every answer is EOF', async () => {
    // The minimal-host path: no template collected, so the broker and queue
    // questions are skipped under the same predicate that refuses them.
    const { args, questions } = await resolve(['svc'], [undefined, undefined]);
    expect(questions).toEqual(['Runtime?', 'Template?']);
    expect(args.flags['runtime']).toBeUndefined();
    expect(args.flags['template']).toBeUndefined();
    expect(args.flags['broker']).toBeUndefined();
  });

  it('defaults the Template question to the minimal arm, not the first registry entry', async () => {
    // Bare Enter takes the FIRST choice, so the default arm must be spelled
    // first and must record NOTHING: an absent --template is how the pipeline
    // reaches MINIMAL_HOST, exactly what --yes takes. The registry starts with
    // `rest`, which used to leak through as the interactive default.
    const seen: Record<string, readonly PromptChoice[]> = {};
    const prompter: Prompter = {
      select(question, choices) {
        seen[question] = choices;
        return Promise.resolve({ kind: 'answer', value: 'minimal' });
      },
    };
    const result = await resolveNewChoices(parseArgs(['svc']), prompter, () => {});
    if (result.kind !== 'resolved') throw new Error(`unexpected ${result.kind}`);
    // The class-based alias is omitted: two names for one project with nothing
    // telling them apart is what the alias annotation exists to prevent.
    expect(seen['Template?']?.map((choice) => choice.value)).toEqual([
      'minimal',
      'rest',
      'microservice',
      'full-stack',
    ]);
    expect(result.args.flags['template']).toBeUndefined();
  });

  it('stops asking immediately when a question is cancelled', async () => {
    const questions: string[] = [];
    const result = await resolveNewChoices(
      parseArgs(['svc']),
      {
        select(question) {
          questions.push(question);
          return Promise.resolve(
            question === 'Template?' ? { kind: 'cancelled' } : { kind: 'answer', value: 'deno' },
          );
        },
      },
      () => {},
    );
    expect(result).toEqual({ kind: 'cancelled' });
    expect(questions).toEqual(['Runtime?', 'Template?']);
  });
});

for (const question of [
  'Runtime?',
  'Code style?',
  'Message broker?',
  'Job queue?',
  'Logger?',
  'Which broker should the workspace members share?',
]) {
  it(`stops at a cancelled ${question} prompt`, async () => {
    const asked: string[] = [];
    const argv = question.includes('workspace') ? ['svc', '--workspace'] : ['svc'];
    const result = await resolveNewChoices(
      parseArgs(argv),
      {
        select(current, choices) {
          asked.push(current);
          return Promise.resolve(
            current === question
              ? { kind: 'cancelled' as const }
              : {
                  kind: 'answer' as const,
                  value: current === 'Template?' ? 'microservice' : choices[0]!.value,
                },
          );
        },
      },
      () => {},
    );
    expect(result).toEqual({ kind: 'cancelled' });
    expect(asked.at(-1)).toBe(question);
  });
}

/**
 * The arms whose workspace description claims every member shares the backend.
 * `memory` is the one arm that never did: a standalone project takes the same
 * in-process default a workspace falls back to.
 */
const SHARED_ARMS: readonly string[] = [
  'redis',
  'rabbitmq',
  'nats',
  'kafka',
  'pubsub',
  'service-bus',
];

it('uses standalone broker and queue labels while workspace broker labels retain sharing', async () => {
  /** Records every question's full choices, answering none of them. */
  const menusOf = async (
    argv: readonly string[],
  ): Promise<Map<string, readonly PromptChoice[]>> => {
    const menus = new Map<string, readonly PromptChoice[]>();
    await resolveNewChoices(
      parseArgs(argv),
      {
        select(question, choices) {
          menus.set(question, choices);
          return Promise.resolve({ kind: 'unavailable' as const });
        },
      },
      () => {},
    );
    return menus;
  };

  // The microservice host leaves every backend legal, so the standalone run
  // offers the FULL broker and queue lists — the table the label rule iterates.
  const standalone = await menusOf([
    'svc',
    '--runtime',
    'node',
    '--template',
    'microservice',
    '--style',
    'functional',
    '--logger',
    'console',
  ]);
  expect(standalone.get('Message broker?')?.map((choice) => choice.value)).toEqual([
    ...listBrokers(),
  ]);
  expect(standalone.get('Job queue?')?.map((choice) => choice.value)).toEqual([...listQueues()]);
  for (const choices of [standalone.get('Message broker?'), standalone.get('Job queue?')]) {
    for (const choice of choices ?? []) {
      expect(choice.label).not.toContain('shared by every member');
    }
  }

  const workspace = await menusOf(['svc', '--runtime', 'node', '--workspace']);
  const shared = workspace.get('Which broker should the workspace members share?');
  expect(shared?.map((choice) => choice.value)).toEqual([...BROKERS]);
  for (const choice of shared ?? []) {
    if (SHARED_ARMS.includes(choice.value)) {
      expect(choice.label).toContain('shared by every member');
    } else {
      expect(choice.label).not.toContain('shared by every member');
    }
  }
});
