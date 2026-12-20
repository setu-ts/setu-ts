/**
 * The Swagger UI plugin that supplies a key for empty, required idempotency headers.
 *
 * Embedded into the Swagger UI page through `Function.prototype.toString()`, so the factory must be
 * self-contained: no imports, and nothing it reads from outside its own parameters. Not exported
 * from the package barrel.
 *
 * @module
 */

/** What the plugin reads from the browser to generate keys. */
export interface IdempotencyKeyScope {
  readonly crypto: { getRandomValues(bytes: Uint8Array): Uint8Array };
}

type PathMethod = readonly [path: string, method: string];

interface IParameter {
  get(field: string): unknown;
}

interface IResolvedSpec {
  getIn(path: readonly string[]): { toArray(): IParameter[] } | undefined;
}

interface ISwaggerSystem {
  readonly specSelectors: {
    specJsonWithResolvedSubtrees(): IResolvedSpec;
    parameterWithMetaByIdentity(pathMethod: PathMethod, param: IParameter): IParameter | undefined;
  };
  readonly specActions: {
    changeParamByIdentity(pathMethod: PathMethod, param: IParameter, value: string): void;
  };
}

type ExecuteArgs = { readonly path: string; readonly method: string };
type Action<First, Rest extends unknown[], Result> = (first: First, ...rest: Rest) => Result;
type WrapAction<First> = <Rest extends unknown[], Result>(
  original: Action<First, Rest, Result>,
  system: ISwaggerSystem,
) => Action<First, Rest, Result>;

interface IIdempotencyKeyPlugin {
  readonly statePlugins: {
    readonly spec: {
      readonly wrapActions: {
        readonly validateParams: WrapAction<PathMethod>;
        readonly execute: WrapAction<ExecuteArgs>;
      };
    };
  };
}

/**
 * Builds the plugin factory. Validation fills empty required marked headers. Execute first lets
 * Swagger UI read the values, then clears each generated key still in its header field.
 *
 * @param scope - The browser globals (`window` in the page)
 * @returns The factory Swagger UI calls to install the action wrappers
 */
export function createIdempotencyKeyPlugin(
  scope: IdempotencyKeyScope,
): () => IIdempotencyKeyPlugin {
  // Track generated values by operation and then by parameter location and name.
  const generated = new Map<string, Map<string, string>>();
  // Keys already sent whose box has not been cleared yet, by operation.
  const sent = new Map<string, Map<string, string>>();
  const parameterId = (param: IParameter): string =>
    JSON.stringify([param.get('in'), param.get('name')]);

  const uuid = (): string => {
    const bytes = scope.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };

  const marked = (system: ISwaggerSystem, [path, method]: PathMethod): Map<string, IParameter> => {
    // Parameter identity must come from the resolved spec. Metadata adds a value and changes it.
    const spec = system.specSelectors.specJsonWithResolvedSubtrees();
    const pathParams = spec.getIn(['paths', path, 'parameters'])?.toArray() ?? [];
    const operationParams = spec.getIn(['paths', path, method, 'parameters'])?.toArray() ?? [];
    const params = new Map<string, IParameter>();
    for (const param of [...pathParams, ...operationParams]) {
      params.set(parameterId(param), param);
    }
    for (const [id, param] of params) {
      if (
        param.get('in') !== 'header' ||
        param.get('x-setu-idempotency-key') !== true ||
        param.get('required') !== true
      ) {
        params.delete(id);
      }
    }
    return params;
  };

  const valueOf = (system: ISwaggerSystem, pathMethod: PathMethod, param: IParameter): unknown =>
    system.specSelectors.parameterWithMetaByIdentity(pathMethod, param)?.get('value');

  return () => ({
    statePlugins: {
      spec: {
        wrapActions: {
          validateParams:
            (original, system) =>
            (pathMethod, ...rest) => {
              try {
                const operationId = JSON.stringify(pathMethod);
                const leftover = sent.get(operationId);
                for (const [id, param] of marked(system, pathMethod)) {
                  const value = valueOf(system, pathMethod, param);
                  // Swagger UI stores a box the person cleared as `null`. A key already sent
                  // whose cleanup failed is still ours: replace it rather than resend it.
                  if (
                    value === undefined ||
                    value === null ||
                    value === '' ||
                    (leftover !== undefined && leftover.get(id) === value)
                  ) {
                    const key = uuid();
                    system.specActions.changeParamByIdentity(pathMethod, param, key);
                    const keys = generated.get(operationId) ?? new Map<string, string>();
                    keys.set(id, key);
                    generated.set(operationId, keys);
                  }
                }
                sent.delete(operationId);
              } catch {
                // Swagger UI still runs its original validation if preparing a key fails.
              }
              return original(pathMethod, ...rest);
            },
          execute:
            (original, system) =>
            (args, ...rest) => {
              const result = original(args, ...rest);
              try {
                const pathMethod: PathMethod = [args.path, args.method];
                const operationId = JSON.stringify(pathMethod);
                const keys = generated.get(operationId);
                generated.delete(operationId);
                if (keys !== undefined) {
                  // Remembered as sent until the box is cleared, so a failed cleanup still lets
                  // the next validation replace the key instead of resending it.
                  sent.set(operationId, keys);
                  for (const [id, param] of marked(system, pathMethod)) {
                    const key = keys.get(id);
                    if (key !== undefined && valueOf(system, pathMethod, param) === key) {
                      system.specActions.changeParamByIdentity(pathMethod, param, '');
                    }
                  }
                  sent.delete(operationId);
                }
              } catch {
                // Swagger UI has already executed the request and its result is still returned.
              }
              return result;
            },
        },
      },
    },
  });
}
