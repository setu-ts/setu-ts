/**
 * Option values of the HTTP security middlewares. Every option of every
 * options interface is refused, through the plugin and through the standalone
 * middleware, for each value the shared fixture refuses for its kind, and its
 * control values construct through both.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, CLIENT_IP_STATE_KEY } from '@setu-ts/common';
import type { CorsOptions } from '../../src/middleware/cors-middleware.ts';
import type { CsrfOptions } from '../../src/middleware/csrf-middleware.ts';
import type { IpSecurityOptions } from '../../src/middleware/ip-security-middleware.ts';
import type { RequestSizeOptions } from '../../src/middleware/request-size-middleware.ts';
import type {
  ContentSecurityPolicyOptions,
  SecurityHeadersOptions,
  StrictTransportSecurityOptions,
} from '../../src/middleware/security-headers-middleware.ts';
import {
  CROSS_ORIGIN_EMBEDDER_POLICIES,
  CROSS_ORIGIN_OPENER_POLICIES,
  CROSS_ORIGIN_RESOURCE_POLICIES,
  REFERRER_POLICIES,
  X_CONTENT_TYPE_OPTIONS,
  X_FRAME_OPTIONS,
} from '../../src/middleware/option-values.ts';
import {
  corsMiddleware,
  csrfMiddleware,
  HttpSecurityPlugin,
  ipSecurityMiddleware,
  requestSizeMiddleware,
  securityHeadersMiddleware,
} from '../../src/index.ts';
import { createFakeContext } from '../fixtures/fake-request-context.ts';
import type { HttpSecurityPluginOptions } from '../../src/index.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = 'boolean' | 'oneOf' | 'text' | 'number' | 'textList' | 'pathPatterns';

/** What is checked for one option. */
interface Case {
  readonly kind: Kind;
  /** Labels of odd values this option accepts besides the ones its kind accepts. */
  readonly accept?: readonly string[];
  /** Values that construct through both entry points. */
  readonly controls: readonly unknown[];
  /** Further values that both entry points refuse. */
  readonly refused?: readonly unknown[];
  /** The refusal names the received value. */
  readonly echoes?: boolean;
  /** Further block options every value of this option is built with. */
  readonly base?: Readonly<Record<string, unknown>>;
}

/** An option that no check of this package covers, and why. */
interface Skipped {
  readonly skip: string;
}

type Entry = Case | Skipped;

/** The blocks a plugin option holds, each with the two entry points that read it. */
const BLOCKS = {
  cors: (block: unknown) => [
    () => corsMiddleware(block as CorsOptions),
    () => HttpSecurityPlugin({ cors: block as CorsOptions }),
  ],
  headers: (block: unknown) => [
    () => securityHeadersMiddleware(block as SecurityHeadersOptions),
    () => HttpSecurityPlugin({ headers: block as SecurityHeadersOptions }),
  ],
  csrf: (block: unknown) => [
    () => csrfMiddleware(block as CsrfOptions),
    () => HttpSecurityPlugin({ csrf: block as CsrfOptions }),
  ],
  requestSize: (block: unknown) => [
    () => requestSizeMiddleware(block as RequestSizeOptions),
    () => HttpSecurityPlugin({ requestSize: block as RequestSizeOptions }),
  ],
  ipSecurity: (block: unknown) => [
    () => ipSecurityMiddleware(block as IpSecurityOptions),
    () => HttpSecurityPlugin({ ipSecurity: block as IpSecurityOptions }),
  ],
} as const;

type Block = keyof typeof BLOCKS;

/** Builds both entry points of a block with `option` set to `value`. */
function bothEntryPoints(
  block: Block,
  option: string,
  value: unknown,
  base: Readonly<Record<string, unknown>>,
  nest?: string,
): Array<() => unknown> {
  const settings = { ...base, [option]: value };
  return BLOCKS[block](nest === undefined ? settings : { [nest]: settings });
}

/** The message of a refusal, or `undefined` when nothing was thrown. */
function refusal(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}

/** The fixture's rejecting promise must not surface as an unhandled rejection. */
function settle(value: unknown): void {
  if (value instanceof Promise) void value.catch(() => undefined);
}

/** Declares the cases of every option of one block. */
function declareBlock(
  block: Block,
  cases: Readonly<Record<string, Entry>>,
  base: Readonly<Record<string, unknown>> = {},
  nest?: string,
): void {
  const where = nest === undefined ? block : `${block}.${nest}`;
  describe(`${where} options`, () => {
    for (const [option, entry] of Object.entries(cases)) {
      describe(option, () => {
        if ('skip' in entry) {
          it.skip(`is not checked: ${entry.skip}`, () => undefined);
          return;
        }
        const refuses = (value: unknown): void => {
          settle(value);
          const withBase = { ...base, ...entry.base };
          const messages = bothEntryPoints(block, option, value, withBase, nest).map(refusal);
          // The same wrong value meets the same check through both entry points.
          expect(messages[1]).toBe(messages[0]);
          expect(messages[0]).toContain(option);
          if (entry.echoes !== true) expect(messages[0]).not.toContain(ODD_VALUE_MARKER);
        };
        for (const { label, make } of refusedValues(entry.kind, entry.accept ?? [])) {
          it(`refuses ${label} through the plugin and the middleware`, () => refuses(make()));
        }
        for (const value of entry.refused ?? []) {
          it(`refuses ${JSON.stringify(value)} through both entry points`, () => refuses(value));
        }
        it('accepts its control values through both entry points', () => {
          for (const value of entry.controls) {
            for (const build of bothEntryPoints(
              block,
              option,
              value,
              { ...base, ...entry.base },
              nest,
            )) {
              expect(build).not.toThrow();
            }
          }
        });
      });
    }
  });
}

const OPTIONS_OBJECT = 'read under "options objects" above; its members are checked one by one';

describe('options objects', () => {
  /** Each place that takes an options object, given the value in its place. */
  const readers = {
    HttpSecurityPlugin: (value: never) => HttpSecurityPlugin(value),
    corsMiddleware: (value: never) => corsMiddleware(value),
    securityHeadersMiddleware: (value: never) => securityHeadersMiddleware(value),
    csrfMiddleware: (value: never) => csrfMiddleware(value),
    requestSizeMiddleware: (value: never) => requestSizeMiddleware(value),
    ipSecurityMiddleware: (value: never) => ipSecurityMiddleware(value),
    cors: (value: never) => HttpSecurityPlugin({ cors: value }),
    headers: (value: never) => HttpSecurityPlugin({ headers: value }),
    csrf: (value: never) => HttpSecurityPlugin({ csrf: value }),
    requestSize: (value: never) => HttpSecurityPlugin({ requestSize: value }),
    ipSecurity: (value: never) => HttpSecurityPlugin({ ipSecurity: value }),
  } satisfies Record<keyof Required<HttpSecurityPluginOptions>, (value: never) => unknown> &
    Record<string, (value: never) => unknown>;

  describe.each(Object.entries(readers))('%s', (_name, read) => {
    it.each(refusedValues('object', ['undefined']))('refuses $label', ({ make }) => {
      const value = make();
      settle(value);
      expect(() => read(value as never)).toThrow(/must be an options object/);
    });
    it('accepts an empty object and an absent one', () => {
      expect(() => read({} as never)).not.toThrow();
      expect(() => read(undefined as never)).not.toThrow();
    });
  });

  it.each(['contentSecurityPolicy', 'strictTransportSecurity'])(
    '%s is false or an options object',
    (option) => {
      for (const { make } of refusedValues('object', ['undefined', 'false'])) {
        const value = make();
        settle(value);
        expect(() => securityHeadersMiddleware({ [option]: value })).toThrow(
          /must be an options object/,
        );
      }
      expect(() => securityHeadersMiddleware({ [option]: false })).not.toThrow();
      expect(() => securityHeadersMiddleware({ [option]: {} })).not.toThrow();
    },
  );
});

describe('middleware options', () => {
  declareBlock('cors', {
    enabled: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    origin: {
      kind: 'text',
      accept: [
        'undefined',
        'true',
        'false',
        'function',
        'empty list',
        'marked list',
        'path with control character',
      ],
      controls: [
        true,
        false,
        'https://example.com',
        ['https://example.com', 'https://app.example.com'],
        (origin: string): boolean => origin === 'https://example.com',
      ],
    },
    credentials: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    methods: { kind: 'textList', accept: ['undefined'], controls: [['GET', 'POST']] },
    allowedHeaders: {
      kind: 'textList',
      accept: ['undefined'],
      controls: [['content-type'], []],
    },
    exposedHeaders: { kind: 'textList', accept: ['undefined'], controls: [['X-Request-Id']] },
    maxAge: {
      kind: 'number',
      accept: ['undefined'],
      controls: [0, 600, -1],
      refused: [-2, 1.5],
    },
  } satisfies Record<keyof Required<CorsOptions>, Entry>);

  declareBlock('headers', {
    enabled: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    contentSecurityPolicy: { skip: OPTIONS_OBJECT },
    strictTransportSecurity: { skip: OPTIONS_OBJECT },
    xFrameOptions: {
      kind: 'oneOf',
      accept: ['undefined', 'false'],
      controls: ['DENY', 'deny', 'SameOrigin', false],
    },
    xContentTypeOptions: {
      kind: 'oneOf',
      accept: ['undefined', 'false'],
      controls: ['nosniff', false],
    },
    referrerPolicy: {
      kind: 'oneOf',
      accept: ['undefined', 'false'],
      controls: ['no-referrer', 'no-referrer, strict-origin', 'origin , same-origin', false],
    },
    permissionsPolicy: {
      kind: 'text',
      accept: ['undefined', 'false'],
      controls: ['camera=()', false],
    },
    crossOriginOpenerPolicy: {
      kind: 'oneOf',
      accept: ['undefined', 'false'],
      controls: ['same-origin', false],
      refused: ['navigate-to'],
    },
    crossOriginEmbedderPolicy: {
      kind: 'oneOf',
      accept: ['undefined', 'false'],
      controls: ['credentialless'],
    },
    crossOriginResourcePolicy: {
      kind: 'oneOf',
      accept: ['undefined', 'false'],
      controls: ['same-site'],
    },
  } satisfies Record<keyof Required<SecurityHeadersOptions>, Entry>);

  const cspText = { kind: 'text', accept: ['undefined'], controls: ["'self'"] } as const;
  const cspFlag = { kind: 'boolean', accept: ['undefined'], controls: [true, false] } as const;
  declareBlock(
    'headers',
    {
      defaultSrc: cspText,
      scriptSrc: cspText,
      styleSrc: cspText,
      imgSrc: cspText,
      connectSrc: cspText,
      fontSrc: cspText,
      objectSrc: cspText,
      mediaSrc: cspText,
      frameSrc: cspText,
      workerSrc: cspText,
      manifestSrc: cspText,
      frameAncestors: cspText,
      baseUri: cspText,
      formAction: cspText,
      reportUri: cspText,
      upgradeInsecureRequests: cspFlag,
      nonce: cspFlag,
      styleNonce: { ...cspFlag, base: { nonce: true } },
      reportOnly: cspFlag,
    } satisfies Record<keyof Required<ContentSecurityPolicyOptions>, Entry>,
    { scriptSrc: "'self'", styleSrc: "'self'" },
    'contentSecurityPolicy',
  );

  declareBlock(
    'headers',
    {
      maxAge: {
        kind: 'number',
        accept: ['undefined'],
        controls: [0, 63072000],
        refused: [-1, 1.5],
      },
      includeSubDomains: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
      preload: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    } satisfies Record<keyof Required<StrictTransportSecurityOptions>, Entry>,
    {},
    'strictTransportSecurity',
  );

  declareBlock('csrf', {
    enabled: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    trustedOrigins: {
      kind: 'textList',
      accept: ['undefined'],
      controls: [['https://partner.example'], ['null'], []],
    },
    customHeader: {
      kind: 'text',
      accept: ['undefined'],
      controls: ['X-CSRF-Token'],
      refused: ['X CSRF', 'X-CSRF:', 'X\nCSRF'],
    },
    exclude: {
      kind: 'pathPatterns',
      accept: ['undefined'],
      controls: [['/auth/acs', /^\/public/]],
    },
    acceptNullOriginSameOrigin: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
  } satisfies Record<keyof Required<CsrfOptions>, Entry>);

  declareBlock('requestSize', {
    enabled: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    maxBodySize: {
      kind: 'number',
      accept: ['undefined'],
      controls: [0, 500_000],
      refused: [-1, 1.5, Number.MAX_SAFE_INTEGER + 2],
      echoes: true,
    },
  } satisfies Record<keyof Required<RequestSizeOptions>, Entry>);

  declareBlock('ipSecurity', {
    enabled: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    trustProxy: { kind: 'boolean', accept: ['undefined'], controls: [true, false] },
    ipHeader: {
      kind: 'text',
      accept: ['undefined'],
      controls: ['X-Real-IP'],
      refused: ['X Real IP', 'x-forwarded-for:'],
    },
    forwardedHeader: { kind: 'oneOf', accept: ['undefined'], controls: ['forwarded'] },
    trustedProxies: {
      kind: 'textList',
      base: { trustProxy: true },
      controls: [['10.0.0.0/8'], ['2001:db8::/32'], []],
    },
    proxyHops: {
      kind: 'number',
      accept: ['undefined'],
      controls: [0, 1],
      refused: [-1, 1.5],
      echoes: true,
    },
    trustForwardedHost: {
      kind: 'boolean',
      accept: ['undefined'],
      base: { trustProxy: true, trustedProxies: ['10.0.0.0/8'] },
      controls: [true, false],
    },
  } satisfies Record<keyof Required<IpSecurityOptions>, Entry>);
});

describe('header words', () => {
  const HEADERS = [
    ['xFrameOptions', X_FRAME_OPTIONS],
    ['xContentTypeOptions', X_CONTENT_TYPE_OPTIONS],
    ['crossOriginOpenerPolicy', CROSS_ORIGIN_OPENER_POLICIES],
    ['crossOriginEmbedderPolicy', CROSS_ORIGIN_EMBEDDER_POLICIES],
    ['crossOriginResourcePolicy', CROSS_ORIGIN_RESOURCE_POLICIES],
  ] as const;

  it.each(HEADERS)('%s takes each of its words through both entry points', (option, words) => {
    expect(words.length).toBeGreaterThan(0);
    for (const word of words) {
      expect(() => securityHeadersMiddleware({ [option]: word })).not.toThrow();
      expect(() => HttpSecurityPlugin({ headers: { [option]: word } })).not.toThrow();
    }
  });

  it.each(HEADERS)('%s refuses a word it does not take, naming the option', (option, words) => {
    const wrong = `${words[0]}-other`;
    const messages = [
      refusal(() => securityHeadersMiddleware({ [option]: wrong })),
      refusal(() => HttpSecurityPlugin({ headers: { [option]: wrong } })),
    ];
    expect(messages[1]).toBe(messages[0]);
    expect(messages[0]).toContain(`'headers.${option}' must be one of`);
    for (const word of words) expect(messages[0]).toContain(`'${word}'`);
  });

  it('Referrer-Policy takes one or more of the eight policies around commas', () => {
    expect(REFERRER_POLICIES).toHaveLength(8);
    for (const policy of REFERRER_POLICIES) {
      expect(() => securityHeadersMiddleware({ referrerPolicy: policy })).not.toThrow();
      expect(() =>
        securityHeadersMiddleware({ referrerPolicy: `${policy}, ${policy}` }),
      ).not.toThrow();
    }
    for (const wrong of [`${REFERRER_POLICIES[0]},other`, `${REFERRER_POLICIES[0]},`, ',']) {
      expect(refusal(() => securityHeadersMiddleware({ referrerPolicy: wrong }))).toContain(
        'referrerPolicy',
      );
    }
  });

  it.each(['crossOriginOpenerPolicy', 'crossOriginEmbedderPolicy'])(
    '%s takes a report-to parameter and no other text after its word',
    async (option) => {
      const word = option === 'crossOriginOpenerPolicy' ? 'same-origin' : 'require-corp';
      const value = `${word}; report-to="isolation"`;
      const { ctx, response } = createFakeContext();
      await securityHeadersMiddleware({ [option]: value })(ctx, () => Promise.resolve());
      const header = option.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      expect(response.headers.get(header)).toBe(value);
      for (const wrong of [`${word};`, `${word}; other="x"`, `${word} x`, `x; report-to="a"`]) {
        expect(() => securityHeadersMiddleware({ [option]: wrong })).toThrow(/must be one of/);
      }
    },
  );

  it('X-Frame-Options is sent in the case it was given', async () => {
    const { ctx, response } = createFakeContext();
    await securityHeadersMiddleware({ xFrameOptions: 'sameOrigin' })(ctx, () => Promise.resolve());
    expect(response.headers.get('x-frame-options')).toBe('sameOrigin');
  });
});

describe('trustedProxies with trustProxy', () => {
  it('refuses a member that is present and undefined through both entry points', () => {
    const messages = bothEntryPoints('ipSecurity', 'trustedProxies', undefined, {
      trustProxy: true,
    }).map(refusal);
    expect(messages[1]).toBe(messages[0]);
    expect(messages[0]).toContain("'ipSecurity.trustedProxies' must be a list of strings");
  });

  it('refuses a proxyHops member that is present and undefined through both entry points', () => {
    const messages = bothEntryPoints('ipSecurity', 'proxyHops', undefined, {
      trustProxy: true,
    }).map(refusal);
    expect(messages[1]).toBe(messages[0]);
    expect(messages[0]).toContain("'ipSecurity.proxyHops' must be a non-negative integer");
    expect(() => ipSecurityMiddleware({ proxyHops: undefined } as never)).not.toThrow();
  });

  it('accepts an undefined member while the other has a value', () => {
    for (const given of [
      { trustedProxies: ['10.0.0.0/8'], proxyHops: undefined },
      { trustedProxies: undefined, proxyHops: 1 },
    ]) {
      expect(() => ipSecurityMiddleware({ trustProxy: true, ...given } as never)).not.toThrow();
    }
  });

  it('reads a member that the options object inherits', () => {
    class Options {
      readonly trustProxy = true;
      get trustedProxies(): readonly string[] | undefined {
        return undefined;
      }
    }
    expect(() => ipSecurityMiddleware(new Options() as IpSecurityOptions)).toThrow(
      /'ipSecurity\.trustedProxies' must be a list of strings/,
    );
  });

  it('keeps the leftmost entry as the client without the member', async () => {
    const { ctx } = createFakeContext({
      request: { headers: { 'X-Forwarded-For': '198.51.100.9, 7.7.7.7' } },
    });
    await ipSecurityMiddleware({ trustProxy: true })(ctx, () => Promise.resolve());
    expect(ctx.state.get(CLIENT_IP_STATE_KEY)).toBe('198.51.100.9');
  });

  it('resolves from the right with a list', async () => {
    const { ctx } = createFakeContext({
      request: {
        headers: { 'X-Forwarded-For': '198.51.100.9, 7.7.7.7, 10.0.0.1' },
        ip: '10.0.0.2',
      },
    });
    await ipSecurityMiddleware({ trustProxy: true, trustedProxies: ['10.0.0.0/8'] })(ctx, () =>
      Promise.resolve(),
    );
    expect(ctx.state.get(CLIENT_IP_STATE_KEY)).toBe('7.7.7.7');
  });
});

describe('CORS origin', () => {
  const WRONG = [
    '*',
    'https://*.example',
    'https://a.example, https://b.example',
    ['*'],
    ['https://*.example'],
    ['https://a.example,b'],
  ];

  it.each(WRONG)('refuses %j through both entry points', (origin) => {
    const messages = [
      refusal(() => corsMiddleware({ origin: origin as string })),
      refusal(() => HttpSecurityPlugin({ cors: { origin: origin as string } })),
    ];
    expect(messages[1]).toBe(messages[0]);
    expect(messages[0]).toContain('origin: true');
    expect(messages[0]).toContain('a list of origins');
  });

  it('allows each origin of a list and reflects origin: true', async () => {
    const list = corsMiddleware({ origin: ['https://a.example', 'https://b.example'] });
    const { ctx, response } = createFakeContext({
      request: { headers: { Origin: 'https://b.example' } },
    });
    await list(ctx, () => Promise.resolve());
    expect(response.headers.get('access-control-allow-origin')).toBe('https://b.example');

    const reflect = corsMiddleware({ origin: true });
    const second = createFakeContext({ request: { headers: { Origin: 'https://any.test' } } });
    await reflect(second.ctx, () => Promise.resolve());
    expect(second.response.headers.get('access-control-allow-origin')).toBe('https://any.test');
  });

  it('calls a matcher on the options object it belongs to', async () => {
    const cors = {
      allow: 'https://app.example.com',
      origin(origin: string): boolean {
        return origin === this.allow;
      },
    };
    const { ctx, response } = createFakeContext({
      request: { headers: { Origin: 'https://app.example.com' } },
    });
    await corsMiddleware(cors)(ctx, () => Promise.resolve());
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it('reads a matcher that answers with a promise', async () => {
    for (const [answer, allowed] of [
      [true, 'https://app.example.com'],
      ['https://app.example.com', 'https://app.example.com'],
      [false, undefined],
      ['', undefined],
    ] as const) {
      const { ctx, response } = createFakeContext({
        request: { headers: { Origin: 'https://app.example.com' } },
      });
      await corsMiddleware({ origin: () => Promise.resolve(answer) })(ctx, () => Promise.resolve());
      expect(response.headers.get('access-control-allow-origin')).toBe(allowed);
    }
  });

  it.each([1, ['https://app.example.com'], {}, null, undefined])(
    'a matcher answer of %j adds no headers, and is logged once',
    async (answer) => {
      const warnings: string[] = [];
      const logger = {
        warn: (message: string) => warnings.push(message),
        debug: () => undefined,
      };
      const middleware = corsMiddleware({
        origin: () => answer as never,
      });
      for (let request = 0; request < 2; request++) {
        const { ctx, response, nextCalled } = createFakeContext({
          request: { headers: { Origin: 'https://app.example.com' } },
          services: new Map([[CAPABILITIES.LOGGER, logger]]),
        });
        await middleware(ctx, () => {
          nextCalled.push(true);
          return Promise.resolve();
        });
        expect(response.headers.get('access-control-allow-origin')).toBeUndefined();
        expect(nextCalled).toEqual([true]);
      }
      if (answer === undefined) {
        expect(warnings).toEqual([]);
      } else {
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("'cors.origin' callback must return a boolean");
      }
    },
  );
});

describe('browser origin validation', () => {
  const ACCEPTED = [
    'null',
    'https://a.test',
    'http://a.test',
    'http://localhost:3000',
    'https://a.test:8443',
    'capacitor://localhost',
    'capacitor://localhost:8080',
    'tauri://localhost',
    'chrome-extension://abcdefghijklmnop',
    'app://-',
    'safari-web-extension://E4F5C1B1-AAAA',
  ];
  const REFUSED = [
    'https://a.test/',
    'https://A.test',
    'a.test',
    'https://a.test:443',
    'http://a.test:80',
    'https://a.test/app',
    'https://user@a.test',
    'https://bücher.example',
    'capacitor://localhost/',
    'http://',
    'Tauri://localhost',
  ];
  const MESSAGE = (option: string): string =>
    `http-security-plugin: '${option}' must be an origin as a browser sends it: a lower-case ` +
    'scheme, without a default port, path or final slash; an http or https host is lower ' +
    'case too, while another scheme keeps the letter case of its authority.';

  const corsText = (origin: string): Array<() => unknown> => [
    () => corsMiddleware({ origin }),
    () => HttpSecurityPlugin({ cors: { origin } }),
  ];
  const corsList = (origin: string): Array<() => unknown> => [
    () => corsMiddleware({ origin: [origin] }),
    () => HttpSecurityPlugin({ cors: { origin: [origin] } }),
  ];
  const csrfTrusted = (origin: string): Array<() => unknown> => [
    () => csrfMiddleware({ trustedOrigins: [origin] }),
    () => HttpSecurityPlugin({ csrf: { trustedOrigins: [origin] } }),
  ];

  it.each(ACCEPTED)('accepts %j through cors text, cors list and csrf trustedOrigins', (origin) => {
    for (const build of [...corsText(origin), ...corsList(origin), ...csrfTrusted(origin)]) {
      expect(build).not.toThrow();
    }
  });

  it('keeps the letter case of a non-http authority: chrome-extension://AbCdef is accepted', () => {
    // Only the scheme must be lower case; the authority of another scheme is
    // stored and compared as the browser sent it.
    for (const build of [
      ...corsText('chrome-extension://AbCdef'),
      ...corsList('chrome-extension://AbCdef'),
      ...csrfTrusted('chrome-extension://AbCdef'),
    ]) {
      expect(build).not.toThrow();
    }
  });

  it.each(REFUSED)('refuses %j through cors text, cors list and csrf trustedOrigins', (origin) => {
    for (const build of corsText(origin)) expect(refusal(build)).toBe(MESSAGE('cors.origin'));
    for (const build of corsList(origin)) expect(refusal(build)).toBe(MESSAGE('cors.origin'));
    for (const build of csrfTrusted(origin)) {
      expect(refusal(build)).toBe(MESSAGE('csrf.trustedOrigins'));
    }
  });

  it.each(['*', ','])('refuses %j in csrf.trustedOrigins with the origin message', (origin) => {
    for (const build of csrfTrusted(origin)) {
      expect(refusal(build)).toBe(MESSAGE('csrf.trustedOrigins'));
    }
  });

  it('does not check origins of disabled cors and csrf blocks', () => {
    const invalid = 'https://a.test/';
    for (const build of [
      () => corsMiddleware({ enabled: false, origin: invalid }),
      () => HttpSecurityPlugin({ cors: { enabled: false, origin: invalid } }),
      () => csrfMiddleware({ enabled: false, trustedOrigins: [invalid] }),
      () => HttpSecurityPlugin({ csrf: { enabled: false, trustedOrigins: [invalid] } }),
    ]) {
      expect(build).not.toThrow();
    }
  });
});
