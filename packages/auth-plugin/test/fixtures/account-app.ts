/**
 * A real kernel application wired for the account flows: cookie sessions,
 * password sign-in, a recording mailer and an in-memory user directory.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IMailer, IPlugin, MailMessage, MailSendResult } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';

import { AuthPlugin, requireAuth } from '../../src/index.ts';
import type {
  AccountDirectory,
  AccountFlowsOptions,
  AccountRecord,
  AuthPluginOptions,
} from '../../src/index.ts';
import { createFakeRuntime } from './fake-runtime.ts';

export const JWT_SECRET = 'account-flows-jwt-secret-at-least-32-bytes';
export const SIGNING_SECRET = 'account-flows-signing-secret-at-least-32-bytes';
export const SESSION_SECRET = 'account-flows-session-secret-at-least-32-bytes';
export const START = 1_800_000_000_000;

/** One sent mail: a plain message, or a template call. */
export type SentMail =
  | { readonly kind: 'message'; readonly message: MailMessage }
  | {
      readonly kind: 'template';
      readonly template: string;
      readonly envelope: Omit<MailMessage, 'html' | 'text'>;
      readonly data: Readonly<Record<string, unknown>>;
    };

/** A mailer that records, and can be told to fail. */
export class RecordingMailer implements IMailer {
  readonly sent: SentMail[] = [];
  fail = false;
  send(message: MailMessage): Promise<MailSendResult> {
    if (this.fail) return Promise.reject(new Error(`smtp refused ${String(message.to)}`));
    this.sent.push({ kind: 'message', message });
    return Promise.resolve({ rejected: [] });
  }
  sendTemplate(
    template: string,
    envelope: Omit<MailMessage, 'html' | 'text'>,
    data: Readonly<Record<string, unknown>>,
  ): Promise<MailSendResult> {
    if (this.fail) return Promise.reject(new Error('template refused'));
    this.sent.push({ kind: 'template', template, envelope, data });
    return Promise.resolve({ rejected: [] });
  }
}

/** A mutable user. */
export interface TestUser {
  id: string;
  email: string;
  emailVerified: boolean;
  passwordHash: string | null;
  sessionVersion: number;
}

/** An in-memory directory over a user list; `setPasswordHash` bumps the session version. */
export class MemoryDirectory implements AccountDirectory {
  readonly users: TestUser[];
  bumpOnPassword = true;
  /** Hand back the stored objects themselves, as a directory over live records may. */
  live = false;
  constructor(users: TestUser[]) {
    this.users = users;
  }
  #snapshot(user: TestUser | undefined): AccountRecord | null {
    if (this.live) return user ?? null;
    return user === undefined
      ? null
      : {
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified,
          passwordHash: user.passwordHash,
        };
  }
  findByEmail(email: string): Promise<AccountRecord | null> {
    return Promise.resolve(
      this.#snapshot(this.users.find((u) => u.email.toLowerCase() === email.toLowerCase())),
    );
  }
  findById(id: string): Promise<AccountRecord | null> {
    return Promise.resolve(this.#snapshot(this.users.find((u) => u.id === id)));
  }
  setPasswordHash(
    id: string,
    hash: string,
    condition: { readonly expectedHash: string | null; readonly expectedEmail: string },
  ): Promise<boolean> {
    const user = this.users.find((u) => u.id === id);
    // A removed account is a refused write, as `UPDATE … WHERE id = ?` matching no row is.
    if (user === undefined) return Promise.resolve(false);
    // The conditional write the contract asks for: refuse when the hash or the
    // address the token was bound to already changed.
    if (user.passwordHash !== condition.expectedHash) return Promise.resolve(false);
    if (user.email !== condition.expectedEmail) return Promise.resolve(false);
    user.passwordHash = hash;
    if (this.bumpOnPassword) user.sessionVersion++;
    return Promise.resolve(true);
  }
  markEmailVerified(id: string, email: string): Promise<boolean> {
    const user = this.users.find((u) => u.id === id);
    if (user === undefined) return Promise.resolve(false);
    // Writes only while the account still has the address; answers whether it wrote.
    if (user.email !== email) return Promise.resolve(false);
    user.emailVerified = true;
    return Promise.resolve(true);
  }
  stamp(id: string): string | null {
    const user = this.users.find((u) => u.id === id);
    return user === undefined ? null : String(user.sessionVersion);
  }
}

/** Options for {@linkcode buildAccountApp}. */
export interface AccountAppOptions {
  /** Overrides; an `undefined` value removes that flow. */
  readonly accounts?: {
    readonly [K in keyof AccountFlowsOptions]?: AccountFlowsOptions[K] | undefined;
  };
  readonly auth?: Partial<AuthPluginOptions>;
  readonly logger?: ILogger;
  readonly withMailer?: boolean;
  /** Further plugins, for example one that registers multi-tenancy. */
  readonly plugins?: readonly IPlugin[];
  /**
   * Runs while the runtime's password hasher derives the new password (PBKDF2
   * only, never the signed-values ring's HKDF), so a test can change the
   * account state between the token's verification and the conditional write.
   */
  readonly onPasswordHash?: () => void;
  /** Installed as the runtime's `waitUntil` (absent by default, as on Node). */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * The fake runtime with the password-hash hook installed: `PasswordHasher.hash`
 * derives through `subtle.deriveBits` with a PBKDF2 algorithm and the hook runs
 * there — after the token verified, before the conditional write. Node brands
 * `this` on every SubtleCrypto method, so the proxy binds each call to the real
 * object; the ring's HKDF derivation is not PBKDF2 and never runs the hook.
 */
function hookedRuntime(onPasswordHash: () => void): ReturnType<typeof createFakeRuntime> {
  const runtime = createFakeRuntime(START);
  const real = runtime.subtle;
  const deriveBits = real.deriveBits.bind(real);
  const subtle = new Proxy(real, {
    get(target, prop) {
      if (prop === 'deriveBits') {
        return (
          algorithm: AlgorithmIdentifier | EcdhKeyDeriveParams | HkdfParams | Pbkdf2Params,
          baseKey: CryptoKey,
          length?: number | null,
        ): Promise<ArrayBuffer> => {
          const name = typeof algorithm === 'string' ? algorithm : algorithm.name;
          if (name === 'PBKDF2') onPasswordHash();
          return deriveBits(algorithm, baseKey, length);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...runtime, subtle };
}

/** The built application and its handles. */
export interface AccountApp {
  readonly app: IKernelApplication;
  readonly mailer: RecordingMailer;
  readonly directory: MemoryDirectory;
  readonly runtime: ReturnType<typeof createFakeRuntime>;
}

/** The token carried by a link the fixture builds. */
export function tokenOf(link: string): string {
  return new URL(link).searchParams.get('token')!;
}

/** The link in a recorded mail. */
export function linkOf(mail: SentMail): string {
  if (mail.kind === 'template') return String(mail.data['link']);
  const match = /https:\/\/app\.test\/\S+/.exec(mail.message.text ?? '');
  return match![0];
}

/**
 * Builds and starts the application. Alice (`alice@example.com`) has a password
 * and an unverified address.
 */
export async function buildAccountApp(options: AccountAppOptions = {}): Promise<AccountApp> {
  const base =
    options.onPasswordHash === undefined
      ? createFakeRuntime(START)
      : hookedRuntime(options.onPasswordHash);
  const runtime =
    options.waitUntil === undefined ? base : { ...base, waitUntil: options.waitUntil };
  const mailer = new RecordingMailer();
  const directory = new MemoryDirectory([
    {
      id: 'alice',
      email: 'alice@example.com',
      emailVerified: false,
      passwordHash: 'pbkdf2$old',
      sessionVersion: 1,
    },
  ]);
  const mailPlugin: IPlugin = {
    name: 'recording-mail',
    version: '1.0.0',
    provides: [CAPABILITIES.MAIL],
    register(ctx) {
      ctx.services.register(CAPABILITIES.MAIL, mailer);
    },
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'node', adapters: { node: () => runtime } }),
      SessionPlugin({ secret: SESSION_SECRET, store: 'memory' }),
      ...(options.withMailer === false ? [] : [mailPlugin]),
      ...(options.plugins ?? []),
      AuthPlugin({
        jwt: { secret: JWT_SECRET },
        signedValues: { secret: SIGNING_SECRET },
        signIn: { providers: [], sessionStamp: (p) => directory.stamp(p.id) },
        accounts: {
          directory,
          passwordReset: { link: (t) => `https://app.test/reset?token=${t}` },
          emailVerification: { link: (t) => `https://app.test/verify?token=${t}` },
          ...options.accounts,
        } as AccountFlowsOptions,
        ...options.auth,
      }),
    ],
  });
  if (options.logger !== undefined) app.services.register(CAPABILITIES.LOGGER, options.logger);
  app.router.post('/login', async (ctx) => {
    await ctx.services
      .get(CAPABILITIES.AUTH_SESSION)
      .signIn(ctx, { id: 'alice', roles: ['user'] }, { methods: ['pwd'] });
    return ctx.response.json({ ok: true });
  });
  app.router.get('/me', {
    middleware: [requireAuth()],
    handler: (ctx) => ctx.response.json({ id: ctx.request.user?.id }),
  });
  await app.start();
  return { app, mailer, directory, runtime };
}
