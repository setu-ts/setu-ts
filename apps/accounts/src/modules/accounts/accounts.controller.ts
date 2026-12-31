/**
 * The account routes: password sign-up and sign-in with a remember box,
 * forgot and reset, email verification, the signed-in profile, and the
 * refresh-token pair.
 */
import type { IRouterApi, IServiceRegistry, MiddlewareFunction } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { conflict, unauthorized } from '@setu-ts/exceptions';
import { requireAuth } from '@setu-ts/auth-plugin';
import type { PasswordHasher, RefreshTokenService } from '@setu-ts/auth-plugin';
import { validateBody, validateQuery } from '@setu-ts/validation-plugin';
import {
  ForgotPasswordBody,
  LinkQuery,
  RefreshBody,
  ResetPasswordBody,
  SignInBody,
  SignUpBody,
  TokenBody,
  VerifyEmailBody,
} from './accounts.schemas.ts';
import {
  ACCOUNTS_DIRECTORY,
  ACCOUNTS_PASSWORD_HASHER,
  ACCOUNTS_RATE_LIMIT,
  REFRESH_TOKENS,
} from './accounts.tokens.ts';
import type { AccountsStore } from './accounts.service.ts';
import { resetFormPage, verificationPage } from './accounts.pages.ts';

const signUpBody = validateBody(SignUpBody);
const signInBody = validateBody(SignInBody);
const forgotBody = validateBody(ForgotPasswordBody);
// Forms too: the mailed reset form posts urlencoded, while the API posts JSON.
const resetBody = validateBody(ResetPasswordBody, { forms: true });
const verifyBody = validateBody(VerifyEmailBody);
const tokenBody = validateBody(TokenBody);
const refreshBody = validateBody(RefreshBody);
const linkQuery = validateQuery(LinkQuery);

/**
 * Registers the account routes.
 *
 * @param router - The application router
 * @param services - The service registry, holding this app's own services
 * @throws {Error} When the registry was not passed
 */
export function registerAccountsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('account routes need the service registry');
  // The composition registers it: one limiter shared by the four routes that
  // hash a password or send mail, so a flood of any of them is bounded.
  const limiter = services.get<MiddlewareFunction>(ACCOUNTS_RATE_LIMIT);

  router.group('/accounts', (routes) => {
    routes.post('/sign-up', {
      middleware: [limiter, signUpBody],
      handler: async (ctx) => {
        const { email, password } = signUpBody.value(ctx);
        const accounts = services.get<AccountsStore>(ACCOUNTS_DIRECTORY);
        const hasher = services.get<PasswordHasher>(ACCOUNTS_PASSWORD_HASHER);
        // Hashed before the duplicate check, so a taken address answers no
        // faster than a free one.
        const user = accounts.create({
          id: ctx.services.get(CAPABILITIES.RUNTIME).uuid(),
          email,
          passwordHash: await hasher.hash(password),
        });
        if (user === null) throw conflict('An account with that email address already exists.');
        // Mails a verification link; the address is not verified yet.
        const verification = await ctx.services
          .get(CAPABILITIES.ACCOUNT_FLOWS)
          .sendEmailVerification(user.id);
        return ctx.response.status(201).json({
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified,
          verification,
        });
      },
    });

    routes.post('/sign-in', {
      middleware: [limiter, signInBody],
      handler: async (ctx) => {
        const { email, password, remember } = signInBody.value(ctx);
        const principal = await ctx.services
          .get(CAPABILITIES.AUTH)
          .verifyCredentials({ identifier: email, secret: password }, ctx.request);
        if (principal === null) throw unauthorized('Invalid email or password.');
        // `remember: true` writes Max-Age=<rememberMaxAge> on the session
        // cookie; `false` leaves it a browser-session cookie.
        const outcome = await ctx.services
          .get(CAPABILITIES.AUTH_SESSION)
          .signIn(ctx, principal, { methods: ['pwd'], remember: remember ?? false });
        const user = services.get<AccountsStore>(ACCOUNTS_DIRECTORY).findUserById(principal.id);
        return ctx.response.json({
          status: outcome.status,
          user:
            user === undefined
              ? null
              : { id: user.id, email: user.email, emailVerified: user.emailVerified },
        });
      },
    });

    routes.get('/me', {
      middleware: [requireAuth()],
      handler: (ctx) => {
        const principal = ctx.request.user;
        if (principal === undefined) throw unauthorized('Sign in first.');
        const user = services.get<AccountsStore>(ACCOUNTS_DIRECTORY).findUserById(principal.id);
        return ctx.response.json({
          id: principal.id,
          email: user?.email ?? null,
          emailVerified: user?.emailVerified ?? false,
        });
      },
    });

    routes.post('/forgot-password', {
      middleware: [limiter, forgotBody],
      handler: async (ctx) => {
        // Answers 202 whether or not the address names an account; the call
        // itself resolves either way, and mails the link after it.
        await ctx.services
          .get(CAPABILITIES.ACCOUNT_FLOWS)
          .requestPasswordReset(forgotBody.value(ctx).email);
        return ctx.response.status(202).json({ status: 'accepted' });
      },
    });

    routes.post('/reset-password', {
      middleware: [resetBody],
      handler: async (ctx) => {
        const { token, password } = resetBody.value(ctx);
        const outcome = await ctx.services
          .get(CAPABILITIES.ACCOUNT_FLOWS)
          .resetPassword(token, password);
        return outcome.status === 'reset'
          ? ctx.response.json({ status: 'reset' })
          : ctx.response.status(400).json({ status: outcome.status });
      },
    });

    routes.post('/verify-email', {
      middleware: [verifyBody],
      handler: async (ctx) => {
        const outcome = await ctx.services
          .get(CAPABILITIES.ACCOUNT_FLOWS)
          .verifyEmail(verifyBody.value(ctx).token);
        return outcome.status === 'verified' || outcome.status === 'already-verified'
          ? ctx.response.json({ status: outcome.status })
          : ctx.response.status(400).json({ status: outcome.status });
      },
    });
  });

  // The two pages the mailed links open. The reset page only shows the form;
  // redeeming stays with POST /accounts/reset-password, which accepts the
  // form's urlencoded post as well as JSON. No CSRF middleware is configured
  // for this example, and the reset token itself is the capability the form
  // carries, so the post needs no session.
  router.get('/verify-email', {
    middleware: [linkQuery],
    handler: async (ctx) => {
      const outcome = await ctx.services
        .get(CAPABILITIES.ACCOUNT_FLOWS)
        .verifyEmail(linkQuery.value(ctx).token);
      const accepted = outcome.status === 'verified' || outcome.status === 'already-verified';
      return ctx.response.status(accepted ? 200 : 400).html(verificationPage(outcome.status));
    },
  });

  router.get('/reset-password', {
    middleware: [linkQuery],
    handler: (ctx) => ctx.response.html(resetFormPage(linkQuery.value(ctx).token)),
  });

  // A token pair, and its rotation. The service is built on first use, because
  // the JWT capability it needs exists only after the application starts.
  router.post('/token', {
    middleware: [limiter, tokenBody],
    handler: async (ctx) => {
      const { email, password } = tokenBody.value(ctx);
      const principal = await ctx.services
        .get(CAPABILITIES.AUTH)
        .verifyCredentials({ identifier: email, secret: password }, ctx.request);
      if (principal === null) throw unauthorized('Invalid email or password.');
      const pair = await services.get<RefreshTokenService>(REFRESH_TOKENS).issue(principal);
      return ctx.response.json(pair);
    },
  });

  router.post('/token/refresh', {
    middleware: [refreshBody],
    handler: async (ctx) => {
      const pair = await services
        .get<RefreshTokenService>(REFRESH_TOKENS)
        .refresh(refreshBody.value(ctx).refreshToken);
      if (pair === null) {
        throw unauthorized('The refresh token is invalid, expired or has been revoked.');
      }
      return ctx.response.json(pair);
    },
  });
}
