import { describe, expect, it, vi } from 'vitest';
import type { IdempotencyKeyScope } from '../../src/ui/swagger-idempotency-key.ts';
import { createIdempotencyKeyPlugin } from '../../src/ui/swagger-idempotency-key.ts';

type WrapActions = ReturnType<
  ReturnType<typeof createIdempotencyKeyPlugin>
>['statePlugins']['spec']['wrapActions'];
type System = Parameters<WrapActions['validateParams']>[1];
type Parameter = Parameters<System['specActions']['changeParamByIdentity']>[1];
type PathMethod = Parameters<System['specActions']['changeParamByIdentity']>[0];
type ExecuteArgs = Parameters<Parameters<WrapActions['execute']>[0]>[0];

const PATH_METHOD = ['/things', 'post'] as const;
const EXECUTE_ARGS = { path: PATH_METHOD[0], method: PATH_METHOD[1] };

function parameter(fields: Readonly<Record<string, unknown>> = {}): Parameter {
  const data: Readonly<Record<string, unknown>> = {
    name: 'Idempotency-Key',
    in: 'header',
    required: true,
    'x-setu-idempotency-key': true,
    ...fields,
  };
  return { get: (field) => data[field] };
}

function setup({
  path = [],
  operation = [],
}: {
  path?: readonly Parameter[];
  operation?: readonly Parameter[];
} = {}) {
  let nextByte = 0;
  const scope: IdempotencyKeyScope = {
    crypto: { getRandomValues: (bytes) => bytes.fill(++nextByte) },
  };
  const values = new Map<Parameter, string | null>();
  const params = new Map([
    [JSON.stringify(['paths', PATH_METHOD[0], 'parameters']), path],
    [JSON.stringify(['paths', ...PATH_METHOD, 'parameters']), operation],
  ]);
  const specJsonWithResolvedSubtrees = vi.fn(() => ({
    getIn: (segments: readonly string[]) => {
      const list = params.get(JSON.stringify(segments));
      return list === undefined ? undefined : { toArray: () => [...list] };
    },
  }));
  const changeParamByIdentity = vi.fn<System['specActions']['changeParamByIdentity']>(
    (...[, param, value]) => {
      values.set(param, value);
    },
  );
  const system: System = {
    specSelectors: {
      specJsonWithResolvedSubtrees,
      parameterWithMetaByIdentity: (_pathMethod, param) => ({
        get: (field) => (field === 'value' ? values.get(param) : undefined),
      }),
    },
    specActions: { changeParamByIdentity },
  };
  const { validateParams, execute } =
    createIdempotencyKeyPlugin(scope)().statePlugins.spec.wrapActions;
  const validateOriginal = vi.fn(() => 'validated');
  const executeOriginal = vi.fn(() => Promise.resolve('executed'));
  return {
    changeParamByIdentity,
    execute: execute(executeOriginal, system),
    executeOriginal,
    specJsonWithResolvedSubtrees,
    system,
    validate: validateParams(validateOriginal, system),
    validateOriginal,
    values,
    wrapActions: { execute, validateParams },
  };
}

describe('Swagger UI idempotency key plugin', () => {
  it('fills an empty required marked header before validation and forwards the arguments and result', () => {
    const header = parameter();
    const { changeParamByIdentity, system, values, wrapActions } = setup({ operation: [header] });
    values.set(header, '');
    const result = { validated: true };
    const original = vi.fn<
      (pathMethod: PathMethod, isOAS3: boolean, extra: string) => typeof result
    >(() => {
      expect(values.get(header)).toBeTruthy();
      return result;
    });

    expect(wrapActions.validateParams(original, system)(PATH_METHOD, true, 'extra')).toBe(result);
    expect(original).toHaveBeenCalledExactlyOnceWith(PATH_METHOD, true, 'extra');
    expect(changeParamByIdentity).toHaveBeenCalledExactlyOnceWith(
      PATH_METHOD,
      header,
      values.get(header),
    );
  });

  it('executes with the generated key before clearing the header and returns the original result', () => {
    const header = parameter();
    const { changeParamByIdentity, system, validate, values, wrapActions } = setup({
      operation: [header],
    });
    validate(PATH_METHOD);
    const key = values.get(header);
    expect(key).toBeTruthy();
    const result = Promise.resolve('sent');
    const original = vi.fn<(args: ExecuteArgs, extra: string) => typeof result>(() => {
      expect(values.get(header)).toBe(key);
      expect(changeParamByIdentity).toHaveBeenCalledTimes(1);
      return result;
    });

    expect(wrapActions.execute(original, system)(EXECUTE_ARGS, 'extra')).toBe(result);
    expect(original).toHaveBeenCalledExactlyOnceWith(EXECUTE_ARGS, 'extra');
    expect(changeParamByIdentity).toHaveBeenLastCalledWith(PATH_METHOD, header, '');
    expect(values.get(header)).toBe('');
  });

  it('generates a different key on each validate and execute cycle', () => {
    const header = parameter();
    const { execute, validate, values } = setup({ operation: [header] });
    validate(PATH_METHOD);
    const first = values.get(header);
    expect(first).toBeTruthy();
    void execute(EXECUTE_ARGS);

    validate(PATH_METHOD);
    const second = values.get(header);
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    void execute(EXECUTE_ARGS);
    expect(values.get(header)).toBe('');
  });

  it('preserves a typed value through validation and execution', () => {
    const header = parameter();
    const { changeParamByIdentity, execute, validate, values } = setup({ operation: [header] });
    values.set(header, 'typed-key');

    validate(PATH_METHOD);
    void execute(EXECUTE_ARGS);
    expect(changeParamByIdentity).not.toHaveBeenCalled();
    expect(values.get(header)).toBe('typed-key');
  });

  it('preserves a value edited after validation and forgets the generated key after execution', () => {
    const header = parameter();
    const { changeParamByIdentity, execute, validate, values } = setup({ operation: [header] });
    validate(PATH_METHOD);
    const generated = values.get(header)!;
    values.set(header, 'edited-key');

    void execute(EXECUTE_ARGS);
    expect(values.get(header)).toBe('edited-key');
    values.set(header, generated);
    void execute(EXECUTE_ARGS);
    expect(values.get(header)).toBe(generated);
    expect(changeParamByIdentity).toHaveBeenCalledTimes(1);
  });

  it('leaves optional marked headers, unmarked headers and marked query parameters untouched', () => {
    const { changeParamByIdentity, execute, validate } = setup({
      operation: [
        parameter({ name: 'Optional-Key', required: false }),
        parameter({ name: 'Unmarked-Key', 'x-setu-idempotency-key': undefined }),
        parameter({ in: 'query' }),
      ],
    });

    validate(PATH_METHOD);
    void execute(EXECUTE_ARGS);
    expect(changeParamByIdentity).not.toHaveBeenCalled();
  });

  it('fills a resolved path-item header unless the operation overrides its name and location', () => {
    const inherited = parameter();
    const overridden = parameter({ name: 'Other-Key' });
    const { changeParamByIdentity, execute, validate, values } = setup({
      path: [inherited, overridden],
      operation: [parameter({ name: 'Other-Key', required: false }), parameter({ in: 'query' })],
    });

    validate(PATH_METHOD);
    expect(values.get(inherited)).toBeTruthy();
    expect(changeParamByIdentity).toHaveBeenCalledExactlyOnceWith(
      PATH_METHOD,
      inherited,
      values.get(inherited),
    );
    void execute(EXECUTE_ARGS);
    expect(changeParamByIdentity).toHaveBeenCalledTimes(2);
    expect(changeParamByIdentity).toHaveBeenLastCalledWith(PATH_METHOD, inherited, '');
  });

  it('calls through without writing when parameters or the path are absent', () => {
    const { changeParamByIdentity, execute, executeOriginal, validate, validateOriginal } = setup();
    for (const path of [PATH_METHOD[0], '/missing']) {
      expect(validate([path, 'post'])).toBe('validated');
      expect(validateOriginal).toHaveBeenLastCalledWith([path, 'post']);
      expect(execute({ path, method: 'post' })).toBe(executeOriginal.mock.results.at(-1)?.value);
      expect(executeOriginal).toHaveBeenLastCalledWith({ path, method: 'post' });
    }
    expect(changeParamByIdentity).not.toHaveBeenCalled();
  });

  it('returns both original results when a selector throws', () => {
    const header = parameter();
    const {
      changeParamByIdentity,
      execute,
      executeOriginal,
      specJsonWithResolvedSubtrees,
      validate,
      validateOriginal,
      values,
    } = setup({ operation: [header] });
    const fail = () => {
      throw new Error('selector unavailable');
    };
    specJsonWithResolvedSubtrees.mockImplementationOnce(fail);
    expect(validate(PATH_METHOD)).toBe('validated');
    expect(validateOriginal).toHaveBeenCalledExactlyOnceWith(PATH_METHOD);
    expect(changeParamByIdentity).not.toHaveBeenCalled();

    validate(PATH_METHOD);
    specJsonWithResolvedSubtrees.mockImplementationOnce(fail);
    expect(execute(EXECUTE_ARGS)).toBe(executeOriginal.mock.results[0].value);
    expect(executeOriginal).toHaveBeenCalledExactlyOnceWith(EXECUTE_ARGS);
    // A failed cleanup leaves the sent key in the box; the next validation replaces it rather than
    // resending it, and the following Execute clears the new key.
    const stale = values.get(header);
    validate(PATH_METHOD);
    expect(changeParamByIdentity).toHaveBeenCalledTimes(2);
    expect(values.get(header)).not.toBe(stale);
    void execute(EXECUTE_ARGS);
    expect(values.get(header)).toBe('');
  });

  it('keeps a value the person typed over a key whose cleanup failed', () => {
    const header = parameter();
    const { changeParamByIdentity, execute, specJsonWithResolvedSubtrees, validate, values } =
      setup({ operation: [header] });
    validate(PATH_METHOD);
    specJsonWithResolvedSubtrees.mockImplementationOnce(() => {
      throw new Error('selector unavailable');
    });
    void execute(EXECUTE_ARGS);
    values.set(header, 'typed-after');
    validate(PATH_METHOD);
    expect(values.get(header)).toBe('typed-after');
    expect(changeParamByIdentity).toHaveBeenCalledTimes(1);
  });

  it('fills a box the person typed into and then cleared, which Swagger UI stores as null', () => {
    const header = parameter();
    const { changeParamByIdentity, validate, values } = setup({ operation: [header] });
    values.set(header, null);
    validate(PATH_METHOD);
    expect(changeParamByIdentity).toHaveBeenCalledTimes(1);
    expect(values.get(header)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('generates distinct lowercase UUID v4 keys with only getRandomValues', () => {
    const first = parameter();
    const second = parameter({ name: 'Other-Key' });
    const { validate, values } = setup({ operation: [first, second] });
    validate(PATH_METHOD);

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(values.get(first)).toMatch(uuid);
    expect(values.get(second)).toMatch(uuid);
    expect(values.get(second)).not.toBe(values.get(first));
  });

  it('keeps the generated key while validation blocks execution and clears it after execution', () => {
    const header = parameter();
    const { changeParamByIdentity, execute, validate, values } = setup({ operation: [header] });
    validate(PATH_METHOD);
    const key = values.get(header);
    expect(key).toBeTruthy();

    validate(PATH_METHOD);
    expect(values.get(header)).toBe(key);
    expect(changeParamByIdentity).toHaveBeenCalledTimes(1);
    void execute(EXECUTE_ARGS);
    expect(values.get(header)).toBe('');
  });
});
