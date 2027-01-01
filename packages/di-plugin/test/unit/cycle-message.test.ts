/**
 * The cycle finding names the provider classes beside their tokens.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { ContainerValidationError, createContainer } from '../../src/index.ts';

describe('cycle finding text', () => {
  it('shows a useClass provider class beside its token', () => {
    class One {
      constructor(readonly two: unknown) {}
    }
    class Two {
      constructor(readonly one: unknown) {}
    }
    const c = createContainer();
    c.register('one', { useClass: One, inject: ['two'] });
    c.register('two', { useClass: Two, inject: ['one'] });
    let message = '';
    try {
      c.close();
    } catch (error) {
      expect(error).toBeInstanceOf(ContainerValidationError);
      message = (error as Error).message;
    }
    expect(message).toBe(
      'cycle: one (One) → two (Two) → one (One). ' +
        'Break the circle: move the shared part into a third provider.',
    );
  });

  it('shows only the token for factory providers', () => {
    const c = createContainer();
    c.register('one', { useFactory: () => ({}), inject: ['two'] });
    c.register('two', { useFactory: () => ({}), inject: ['one'] });
    let message = '';
    try {
      c.close();
    } catch (error) {
      expect(error).toBeInstanceOf(ContainerValidationError);
      message = (error as Error).message;
    }
    expect(message).toBe(
      'cycle: one → two → one. Break the circle: move the shared part into a third provider.',
    );
  });

  it('leaves missing and captive texts unchanged', () => {
    const c = createContainer();
    c.register('A', { useFactory: () => ({}), inject: ['missing'] }, { scope: 'transient' });
    c.register('holder', { useFactory: () => ({}), inject: ['scoped'] }, { scope: 'singleton' });
    c.register('scoped', { useValue: {} }, { scope: 'scoped' });
    let message = '';
    try {
      c.close();
    } catch (error) {
      expect(error).toBeInstanceOf(ContainerValidationError);
      message = (error as Error).message;
    }
    expect(message).toContain('missing: A → missing (No provider registered)');
    expect(message).toContain(
      'captive: holder → scoped; use @Params(Service(...)) for request services',
    );
  });
});
