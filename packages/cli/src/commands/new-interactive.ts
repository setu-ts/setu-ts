/**
 * The interactive question set for `setu new`.
 *
 * Answers fill in absent flags. Scaffold planning consumes the resulting
 * arguments just as it consumes flags supplied on the command line.
 *
 * The command checks the supplied flags before asking, and each question offers
 * only the answers the command would accept beside them, so no answer ends the
 * run. The first of those is the default. A sole choice is applied without a
 * question, and named when the supplied flags or earlier answers ruled out the
 * others. Broker and queue questions use the same overlay checks as scaffold
 * planning.
 *
 * @module
 */
import type { ParsedArgs } from '../args.ts';
import { isTargetRuntime, TARGET_RUNTIMES } from '../constants.ts';
import { isWorkspaceRuntime } from '../workspace/runtime-profile.ts';
import type { PromptChoice, Prompter, PromptSelection } from '../prompt.ts';
import { standaloneOverlayRefusal } from '../templates/broker.ts';
import { MINIMAL_HOST } from '../templates/minimal.ts';
import { resolveHost } from '../templates/project-files.ts';
import { resolveTemplateChoice } from '../templates/choice.ts';
import { defaultLogger, hasLogger } from '../templates/logger.ts';
import { getTemplate, listTemplates } from '../templates/registry.ts';
import {
  BROKERS,
  brokerSpec,
  listBrokers,
  listQueues,
  standaloneBrokerDescription,
} from '../workspace/transport.ts';

/**
 * The interactive template prompt's default arm.
 *
 * Bare Enter takes the FIRST choice offered, and {@linkcode listTemplates}
 * starts with `rest` — but the documented default (what `--yes` takes, and
 * what a non-terminal takes) is NO `--template` flag, which the pipeline
 * resolves through `choice.template ?? MINIMAL_HOST`. So the prompt spells its
 * own default arm FIRST and selecting it records nothing, making Enter produce
 * exactly what `--yes` produces regardless of registry ordering. It is
 * deliberately not a registry name — `getTemplate('minimal')` is undefined —
 * which is why the arm is consumed here rather than written into the flag.
 */
const TEMPLATE_PROMPT_DEFAULT = 'minimal';

/**
 * Asks the questions whose answers the caller omitted, and returns the flags
 * with the answers filled in.
 *
 * An unavailable question leaves its flag absent, so planning applies the
 * documented default. A cancelled question stops the run.
 *
 * @param args - The parsed arguments
 * @param prompter - The prompt seam; when absent, nothing is ever asked
 * @param log - Echoes each accepted answer as normal output
 * @param refusal - Why the command would refuse these options, given the flags already
 *   settled; `undefined` when they, or some answer to the questions left, are accepted
 * @param error - Prints the refusal that stops the run
 * @returns The filled-in arguments, cancellation, or a refusal
 * @since 0.14.1
 */
export async function resolveNewChoices(
  args: ParsedArgs,
  prompter: Prompter | undefined,
  log: (message: string) => void,
  refusal: (args: ParsedArgs, settled: ReadonlySet<string>) => string | undefined = () => undefined,
  error: (message: string) => void = () => {},
): Promise<
  | { readonly kind: 'resolved'; readonly args: ParsedArgs }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'refused' }
> {
  // The PRIMARY non-interactive guarantee lives at the call site (`ask` is
  // optional and no gate passes it); this guard is the same promise restated
  // for direct callers of this module.
  if (prompter === undefined) return { kind: 'resolved', args };

  const flags: Record<string, string | boolean | readonly string[]> = { ...args.flags };
  const workspace = args.flags['workspace'] === true;
  // Narrowed once for the closure below; the guard above already returned.
  const select = prompter;
  const settled = new Set<string>();
  let stopped: 'cancelled' | 'refused' = 'cancelled';

  function accept(flag: string): boolean {
    settled.add(flag);
    const message = refusal({ positionals: args.positionals, flags }, settled);
    if (message === undefined) return true;
    error(message);
    stopped = 'refused';
    return false;
  }

  /**
   * The answers the command would accept beside the flags supplied and settled so
   * far, silently. The template's default arm stands for an absent flag.
   */
  function accepted(flag: string, choices: readonly PromptChoice[]): readonly PromptChoice[] {
    return choices.filter(
      ({ value }) =>
        refusal(
          {
            positionals: args.positionals,
            flags:
              flag === 'template' && value === TEMPLATE_PROMPT_DEFAULT
                ? flags
                : { ...flags, [flag]: value },
          },
          new Set([...settled, flag]),
        ) === undefined,
    );
  }

  /**
   * Asks one question for an absent flag and records the answer.
   *
   * @param flag - The flag the answer stands in for
   * @param question - The question text
   * @param choices - The acceptable answers, first being the default
   */
  async function ask(
    flag: string,
    question: string,
    all: readonly PromptChoice[],
  ): Promise<boolean> {
    if (flags[flag] !== undefined) return true;
    const choices = accepted(flag, all);
    // Nothing is accepted: the first answer's own refusal says why.
    const sole = choices.length === 0 ? all[0] : choices.length === 1 ? choices[0] : undefined;
    if (sole !== undefined) {
      flags[flag] = sole.value;
      if (!accept(flag)) return false;
      if (all.length > 1) log(`${question} ${sole.value}`);
      return true;
    }
    const selection = await select.select(question, choices);
    if (selection.kind === 'cancelled') return false;
    if (selection.kind === 'unavailable') return accept(flag);
    flags[flag] = selection.value;
    if (!accept(flag)) return false;
    if (selection.shown !== true) log(`${question} ${selection.value}`);
    return true;
  }

  // A workspace cannot be hosted on Cloudflare Workers — each Worker is its own
  // deploy unit — and workspace option validation refuses that pairing. Offering it here
  // anyway would ask a question whose answer is then rejected, which is exactly
  // what the broker and queue gates below exist to prevent; the same rule has
  // to hold for the FIRST question or a workspace session dead-ends after
  // answering every one of them.
  if (
    !(await ask(
      'runtime',
      'Runtime?',
      TARGET_RUNTIMES.filter((name) => !workspace || isWorkspaceRuntime(name)).map((name) => ({
        value: name,
        label: `Target ${name}`,
      })),
    ))
  )
    return { kind: stopped };

  if (workspace) {
    if (
      !(await ask(
        'broker',
        'Which broker should the workspace members share?',
        BROKERS.map((name) => ({ value: name, label: brokerSpec(name).description })),
      ))
    )
      return { kind: stopped };
    return { kind: 'resolved', args: { positionals: args.positionals, flags } };
  }

  // The template question does not go through `ask`: its default arm is NOT
  // the first registry entry. Enter must yield the same scaffold `--yes`
  // yields, which is an ABSENT flag resolved to MINIMAL_HOST downstream —
  // see TEMPLATE_PROMPT_DEFAULT. The alias is omitted: offering two names for
  // one project with nothing telling them apart is exactly what the alias
  // annotation exists to prevent.
  if (flags['template'] === undefined) {
    const choices = accepted('template', [
      {
        value: TEMPLATE_PROMPT_DEFAULT,
        label: 'Runtime plugin alone — the scaffold --yes produces',
      },
      ...listTemplates()
        .filter((template) => template.aliasOf === undefined)
        .map((template) => ({
          value: template.name,
          label: template.description,
        })),
    ]);
    const selection: PromptSelection =
      choices.length === 1
        ? { kind: 'answer', value: choices[0]!.value }
        : await select.select('Template?', choices);
    if (selection.kind === 'cancelled') return { kind: stopped };
    if (selection.kind === 'answer') {
      // The default arm records NOTHING: an absent flag is exactly how the
      // pipeline — and `--yes` — reach MINIMAL_HOST.
      if (selection.value !== TEMPLATE_PROMPT_DEFAULT) flags['template'] = selection.value;
    }
    if (!accept('template')) return { kind: stopped };
    if (selection.kind === 'answer' && selection.shown !== true)
      log(`Template? ${selection.value}`);
  }

  // The style question fires only for a styleable template that has not been
  // styled already. `--yes` skips it, as it skips every prompt, and the
  // pipeline then applies the template's own (functional) style.
  const rawTemplate = flags['template'];
  const styleableTemplate =
    typeof rawTemplate === 'string'
      ? (getTemplate(rawTemplate)?.classBased ?? undefined)
      : undefined;
  if (styleableTemplate !== undefined && flags['style'] === undefined) {
    if (
      !(await ask('style', 'Code style?', [
        { value: 'functional', label: 'Functional — plain functions and factories' },
        { value: 'class-based', label: 'Class-based — decorators and constructor injection' },
      ]))
    )
      return { kind: stopped };
  }

  // The broker and queue questions fire only when the collected answers make
  // the flag legal — derived from the SAME refusal the command enforces, so a
  // prompt whose answer would be refused cannot be asked. An unknown template
  // name skips them here; the pipeline refuses it below with its own message.
  const rawRuntime = flags['runtime'];
  const runtime =
    typeof rawRuntime === 'string' && isTargetRuntime(rawRuntime) ? rawRuntime : 'node';
  // Resolved through the SAME resolver the command uses, so the broker and
  // queue questions run against the styled host — not a second lookup that
  // could disagree with what the pipeline renders.
  const choice = resolveTemplateChoice({ positionals: args.positionals, flags });
  const host = choice.ok
    ? resolveHost(choice.host ?? MINIMAL_HOST, runtime)
    : resolveHost(MINIMAL_HOST, runtime);

  if (host !== undefined) {
    if (standaloneOverlayRefusal('broker', runtime, host) === undefined) {
      if (
        !(await ask(
          'broker',
          'Message broker?',
          listBrokers().map((name) => ({
            value: name,
            label: standaloneBrokerDescription(name),
          })),
        ))
      )
        return { kind: stopped };
    }
    if (standaloneOverlayRefusal('queue', runtime, host) === undefined) {
      if (
        !(await ask(
          'queue',
          'Job queue?',
          listQueues().map((name) => ({
            value: name,
            label: standaloneBrokerDescription(name),
          })),
        ))
      )
        return { kind: stopped };
    }
    if (flags['broker'] === 'redis' || flags['queue'] === 'redis') {
      if (
        !(await ask('redis-client', 'Redis client?', [
          { value: 'ioredis', label: 'ioredis' },
          { value: 'node-redis', label: 'node-redis' },
        ]))
      )
        return { kind: stopped };
    }
    if (hasLogger(host)) {
      const choices =
        runtime === 'cloudflare-workers' ? ['console'] : [defaultLogger(runtime), 'console'];
      if (
        !(await ask(
          'logger',
          'Logger?',
          choices.map((name) => ({
            value: name,
            label:
              name === 'pino'
                ? 'Pino — structured JSON output'
                : 'Console — portable console output',
          })),
        ))
      )
        return { kind: stopped };
    }
  }

  return { kind: 'resolved', args: { positionals: args.positionals, flags } };
}
