import { describe, expect, it } from 'vitest';
import { deriveNames } from '../../../src/utils/names.ts';
import { generateEventHandler } from '../../../src/schematics/event-handler.ts';
import { parseFields } from '../../../src/utils/fields.ts';
import { artifactOf, assertSeamContract, barrelOf, gateOf, options } from './_shared.ts';
import defaults from '../../fixtures/fields-default-output.json' with { type: 'json' };

describe('event-handler schematic', () => {
  const files = generateEventHandler(deriveNames('order-item'), options());
  const file = artifactOf(files, 'event-handler');

  it('emits the handler plus its seam barrel', () => {
    expect(files.map((f) => f.path)).toEqual([
      'src/events/order-item.event-handler.ts',
      'src/events/index.ts',
    ]);
  });

  it('satisfies the seam contract', () => {
    assertSeamContract('event-handler', 'order-item', ['gizmo', 'billing']);
  });

  it('references the factory by name, not a construction, as the barrel requires', () => {
    // The barrel writes no `new` anywhere: the handler is the artifact's factory
    // BY NAME, which is the single construction site.
    expect(barrelOf(files, 'event-handler').contents).toContain(
      '{ type: ORDER_ITEM_EVENT, handler: createOrderItemEventHandler }',
    );
    expect(barrelOf(files, 'event-handler').contents).toContain(
      'readonly EventHandlerRegistration[]',
    );
    expect(barrelOf(files, 'event-handler').contents).not.toContain('new ');
  });

  it('emits it at src/events/order-item.event-handler.ts', () => {
    expect(file.path).toBe('src/events/order-item.event-handler.ts');
  });

  it('is gated on events-plugin', () => {
    expect(gateOf('event-handler')).toBe('events-plugin');
  });

  it('implements IEventHandler from the events plugin', () => {
    expect(file.contents).toContain("import type { IEventHandler } from '@setu-ts/events-plugin';");
    expect(file.contents).toContain('implements IEventHandler<OrderItemPayload>');
  });

  it('subscribes on the PascalCase event type', () => {
    expect(file.contents).toContain("export const ORDER_ITEM_EVENT = 'OrderItem';");
  });

  it('reads the committed IDomainEvent.data field', () => {
    expect(file.contents).toContain('event.data.id');
    expect(file.contents).not.toContain('event.payload');
  });

  it('states the delivery contract: logged when a logger exists, dropped silently otherwise', () => {
    // V13-19: the comment must not claim unconditional logging — EventsPlugin's
    // default error handler is a silent no-op without a logger.
    expect(file.contents).toContain(
      'a handler that throws is logged when a\n * logger is registered, otherwise dropped silently, and the event is not\n * redelivered.',
    );
  });

  it('emits a zero-parameter factory with a written-out return type', () => {
    // The factory is the single construction site; a written-out return type is
    // required because an inferred one is a JSR slow type.
    expect(file.contents).toContain(
      'export function createOrderItemEventHandler(): OrderItemEventHandler {',
    );
    expect(file.contents).toContain('return new OrderItemEventHandler();');
  });
});

describe('event-handler --fields', () => {
  const names = deriveNames('products');
  const parsed = parseFields('title:string,price:number,active:boolean?');
  if ('message' in parsed) throw new Error(parsed.message);
  const fields = parsed.fields;
  const nodeOptions = (plugins: readonly string[]) => ({
    runtime: 'node' as const,
    plugins: new Set(plugins),
    now: () => 0,
    modules: [],
    artifacts: {},
  });

  for (const [label, plugins] of [
    ['functional', ['common', 'events-plugin']],
    ['class-based', ['common', 'decorator-plugin', 'di-plugin', 'events-plugin']],
  ] as const) {
    it(`${label} payload interface lists exactly the fields`, () => {
      const files = generateEventHandler(names, { ...options(plugins), fields });
      const artifact = files.find(
        (f) => f.path.endsWith('.event-handler.ts') || f.path.endsWith('.ingress.ts'),
      )!;
      expect(artifact.contents).toContain('readonly title: string;');
      expect(artifact.contents).toContain('readonly price: number;');
      expect(artifact.contents).toContain('readonly active?: boolean;');
      expect(artifact.contents).not.toContain('readonly id: string;');
    });
  }

  it('is byte-identical to the default without --fields in both styles', () => {
    expect(generateEventHandler(names, nodeOptions(['common', 'events-plugin']))).toEqual(
      defaults['event-functional'],
    );
    expect(
      generateEventHandler(
        names,
        nodeOptions(['common', 'decorator-plugin', 'di-plugin', 'events-plugin']),
      ),
    ).toEqual(defaults['event-class-based']);
  });
});
