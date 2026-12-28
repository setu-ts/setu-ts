/**
 * CQRS plugin factory.
 *
 * @module
 */
import type {
  ICommandHandler,
  ICqrsFacade,
  IPipelineBehavior,
  IPlugin,
  IPluginContext,
  IQueryHandler,
  RegistryFactory,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  describeValueKind,
  observeRefusedInput,
  optionChecks,
  PLUGIN_PRIORITY,
  resolveRegistryEntry,
} from '@setu-ts/common';
import type {
  CqrsPluginOptions,
  CommandHandlerRegistration,
  QueryHandlerRegistration,
} from '../interfaces/index.ts';
import { CommandBus } from '../bus/command-bus.ts';
import { QueryBus } from '../bus/query-bus.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'cqrs-plugin';

/** The checks for this package's own options. */
const checks = optionChecks('cqrs-plugin');

/**
 * Reads one of the list options; left out is an empty list.
 *
 * @param name - The option
 * @param value - The option as given
 * @returns The list
 * @throws {TypeError} When the value is not a list
 */
function readList<T>(name: keyof CqrsPluginOptions, value: readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `cqrs-plugin: '${name}' must be a list; received ${describeValueKind(value)}.`,
    );
  }
  return value;
}

/**
 * Checks one entry of `behaviors`: a declared one, or the one its factory
 * returned.
 *
 * @param behavior - The entry
 * @param index - Its index in the declared list
 * @returns The same entry
 * @throws {TypeError} When the entry is no object with a `handle` method
 */
function checkBehavior(behavior: IPipelineBehavior, index: number): IPipelineBehavior {
  checks.required.object(`behaviors[${index}]`, behavior);
  checks.required.func(`behaviors[${index}].handle`, behavior.handle);
  return behavior;
}

/**
 * Checks one handler: a declared instance of `commandHandlers` or
 * `queryHandlers`, or the one its factory returned.
 *
 * @param handler - The handler
 * @param at - The option and index as declared, for the refusal text
 * @returns Nothing
 * @throws {TypeError} When the handler is no object with a `handle` method
 */
function checkHandler(handler: ICommandHandler | IQueryHandler, at: string): void {
  checks.required.object(at, handler);
  checks.required.func(`${at}.handle`, handler.handle as () => unknown);
}

/**
 * Checks one entry of `commandHandlers` or `queryHandlers`: an object whose
 * `handler` is a handler instance, or a factory whose result is checked when
 * the factory is called at `onInit`.
 *
 * @param entry - The entry
 * @param index - Its index in the declared list
 * @param option - Which list the entry was declared in
 * @returns Nothing
 * @throws {TypeError} When the entry is no object, its `type` is not
 *   text, or its `handler` is neither a factory nor an object with a `handle`
 *   method
 */
function checkHandlerEntry(
  entry: CommandHandlerRegistration | QueryHandlerRegistration,
  index: number,
  option: 'commandHandlers' | 'queryHandlers',
): void {
  const at = `${option}[${index}]`;
  checks.required.object(at, entry);
  const { type, handler } = entry;
  // Any text is a type, the empty one too; dispatch refuses every other value.
  if (typeof type !== 'string') {
    throw new TypeError(
      `cqrs-plugin: '${at}.type' must be text; received ${describeValueKind(type)}.`,
    );
  }
  if (typeof handler === 'function') return;
  checkHandler(handler, `${at}.handler`);
}

/**
 * Creates the CQRS plugin.
 *
 * Registers three services:
 * - `ICommandBus` under `CAPABILITIES.COMMAND_BUS`
 * - `IQueryBus` under `CAPABILITIES.QUERY_BUS`
 * - `ICqrsFacade` under `CAPABILITIES.CQRS`
 *
 * Single instance only — registering a second `CqrsPlugin()` throws (duplicate
 * capability provider, per kernel behavior).
 *
 * @example
 * ```typescript
 * import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
 *
 * app.register(CqrsPlugin({
 *   behaviors: [timingBehavior],
 *   commandHandlers: [
 *     { type: CREATE_USER, handler: new CreateUserHandler() },
 *     { type: PLACE_ORDER, handler: createPlaceOrderCommandHandler },
 *   ],
 *   queryHandlers: [{ type: GET_USER, handler: new GetUserHandler() }],
 * }));
 * ```
 *
 * `commandHandlers`, `queryHandlers`, and `behaviors` each accept an instance or a
 * `RegistryFactory` (`(services: IServiceRegistry) => T`). A factory is resolved at
 * `onInit` — the first phase at which the registry holds every capability — so it can
 * resolve any capability and build the handler or behavior with it. Instance entries
 * keep their `register()` timing.
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} When `behaviors`, `commandHandlers` or `queryHandlers`
 *   is not a list, or a declared entry is no object, has no text `type`, or
 *   carries no `handle` method where its shape requires one
 * @since 0.1.0
 */
export function CqrsPlugin(options?: CqrsPluginOptions): IPlugin {
  try {
    return createCqrsPlugin(options);
  } catch (refusal) {
    // One value is named; the promises among all of them are observed.
    observeRefusedInput(options);
    throw refusal;
  }
}

/** Builds the plugin of {@linkcode CqrsPlugin}, which reads the promises in refused options. */
function createCqrsPlugin(options?: CqrsPluginOptions): IPlugin {
  const behaviors = readList('behaviors', options?.behaviors);
  const commandHandlers = readList('commandHandlers', options?.commandHandlers);
  const queryHandlers = readList('queryHandlers', options?.queryHandlers);

  // Declared entries are checked HERE, in the plugin factory, before anything
  // is registered: an entry that can never work refuses the construction with
  // a message naming the option and the entry's declared index. A factory
  // entry (a function) is checked when it is called at `onInit`, right after
  // it is resolved, so a wrong result still stops the start.
  for (const [index, behavior] of behaviors.entries()) {
    if (typeof behavior !== 'function') checkBehavior(behavior, index);
  }
  for (const [index, entry] of commandHandlers.entries()) {
    checkHandlerEntry(entry, index, 'commandHandlers');
  }
  for (const [index, entry] of queryHandlers.entries()) {
    checkHandlerEntry(entry, index, 'queryHandlers');
  }

  // Split the two arms once, at plugin construction. Instances keep their
  // `register()` timing (byte-identical to the pre-factory behaviour);
  // factories are resolved at `onInit`, the first phase at which the registry
  // holds every capability — this plugin shares the NORMAL priority band with
  // the capabilities a factory may consume, where order is registration order.
  //
  // Each factory carries the index it holds in the DECLARED array, not its
  // position among the factories: filtering first made the error label name a
  // different — working — entry whenever the two arms were mixed. The entry's
  // `type` travels with it for the same reason, since it identifies the failing
  // registration unambiguously where an index only locates it.
  const commandInstances = commandHandlers.filter(
    (entry): entry is { readonly type: string; readonly handler: ICommandHandler } =>
      typeof entry.handler !== 'function',
  );
  const commandFactories = commandHandlers
    .map((entry, index) => ({ entry, index }))
    .filter(
      (
        slot,
      ): slot is {
        entry: { readonly type: string; readonly handler: RegistryFactory<ICommandHandler> };
        index: number;
      } => typeof slot.entry.handler === 'function',
    );
  const queryInstances = queryHandlers.filter(
    (entry): entry is { readonly type: string; readonly handler: IQueryHandler } =>
      typeof entry.handler !== 'function',
  );
  const queryFactories = queryHandlers
    .map((entry, index) => ({ entry, index }))
    .filter(
      (
        slot,
      ): slot is {
        entry: { readonly type: string; readonly handler: RegistryFactory<IQueryHandler> };
        index: number;
      } => typeof slot.entry.handler === 'function',
    );

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.CQRS, CAPABILITIES.COMMAND_BUS, CAPABILITIES.QUERY_BUS],
    priority: PLUGIN_PRIORITY.NORMAL,

    // eslint-disable-next-line require-await
    async register(ctx: IPluginContext): Promise<void> {
      // Build buses with the configured behaviors. Instance behaviors are
      // passed to the constructors as today; factory behaviors are resolved at
      // onInit and the whole list replaced through setBehaviors.
      const instanceBehaviors = behaviors.filter(
        (entry): entry is IPipelineBehavior => typeof entry !== 'function',
      );
      const commandBus = new CommandBus(instanceBehaviors);
      const queryBus = new QueryBus(instanceBehaviors);

      // Register the declaratively-supplied handler INSTANCES. Done here rather
      // than left to the application because the buses do not exist until this
      // point and `IApplication` exposes no lifecycle hook in which app code
      // could reach them.
      for (const entry of commandInstances) {
        commandBus.register(entry.type, entry.handler);
      }
      for (const entry of queryInstances) {
        queryBus.register(entry.type, entry.handler);
      }

      // Build the facade.
      const facade: ICqrsFacade = {
        commandBus,
        queryBus,
      };

      // Register services.
      ctx.services.register(CAPABILITIES.COMMAND_BUS, commandBus);
      ctx.services.register(CAPABILITIES.QUERY_BUS, queryBus);
      ctx.services.register(CAPABILITIES.CQRS, facade);

      // Register health indicator.
      // eslint-disable-next-line require-await
      ctx.health.register('cqrs', async () => ({
        status: 'up' as const,
        data: {
          commands: commandBus.handlerCount,
          queries: queryBus.handlerCount,
        },
      }));

      // At onInit: resolve the handler factories and the behavior list.
      // Handlers register under their entry's type; the behavior list is
      // resolved WHOLE, in declared order, and installed on both buses so a
      // mixed list runs in declared order rather than instances-then-factories.
      // A factory that throws rejects start(), naming the option and entry.
      ctx.lifecycle.onInit(() => {
        for (const { entry, index } of commandFactories) {
          const handler = resolveRegistryEntry(
            entry.handler,
            ctx.services,
            `CqrsPlugin({ commandHandlers })[${index}] (type "${entry.type}")`,
          );
          // The factory's result is checked right after it is resolved, so a
          // result that can never handle a command still stops the start.
          checkHandler(handler, `commandHandlers[${index}].handler`);
          commandBus.register(entry.type, handler);
        }
        for (const { entry, index } of queryFactories) {
          const handler = resolveRegistryEntry(
            entry.handler,
            ctx.services,
            `CqrsPlugin({ queryHandlers })[${index}] (type "${entry.type}")`,
          );
          checkHandler(handler, `queryHandlers[${index}].handler`);
          queryBus.register(entry.type, handler);
        }

        const resolved = behaviors.map((entry, index) =>
          typeof entry === 'function'
            ? checkBehavior(
                resolveRegistryEntry(entry, ctx.services, `CqrsPlugin({ behaviors })[${index}]`),
                index,
              )
            : entry,
        );
        commandBus.setBehaviors(resolved);
        queryBus.setBehaviors(resolved);
      });

      // Register shutdown hook.
      // eslint-disable-next-line require-await
      ctx.lifecycle.onClose(async () => {
        commandBus.clear();
        queryBus.clear();
      });
    },
  };
}
