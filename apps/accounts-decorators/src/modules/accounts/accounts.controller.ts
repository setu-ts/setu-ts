/**
 * The account routes: password sign-up and sign-in with a remember box,
 * forgot and reset, email verification, the signed-in profile, and the
 * refresh-token pair.
 *
 * @module
 */
import type { z } from 'zod';
import type {
  HandlerResult,
  IAccountFlows,
  IRequestContext,
  IAuthService,
  IAuthSessionService,
  IRuntimeServices,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { conflict, unauthorized } from '@setu-ts/exceptions';
import { requireAuth } from '@setu-ts/auth-plugin';
import type { PasswordHasher, RefreshTokenService } from '@setu-ts/auth-plugin';
import {
  Body,
  Controller,
  Ctx,
  Get,
  Inject,
  Params,
  Post,
  Query,
  UseGuards,
  UseMiddleware,
  ValidateBody,
  ValidateQuery,
} from '@setu-ts/decorator-plugin';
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

/** The validated sign-up body the handler reads. */
type SignUpBodyValue = z.infer<typeof SignUpBody>;
/** The validated sign-in body the handler reads. */
type SignInBodyValue = z.infer<typeof SignInBody>;
/** The validated forgot-password body the handler reads. */
type ForgotPasswordBodyValue = z.infer<typeof ForgotPasswordBody>;
/** The validated reset body the handler reads, from JSON or the mailed form. */
type ResetPasswordBodyValue = z.infer<typeof ResetPasswordBody>;
/** The validated verify-email body the handler reads. */
type VerifyEmailBodyValue = z.infer<typeof VerifyEmailBody>;
/** The validated token-exchange body the handler reads. */
type TokenBodyValue = z.infer<typeof TokenBody>;
/** The validated refresh body the handler reads. */
type RefreshBodyValue = z.infer<typeof RefreshBody>;
/** The validated link query the page handlers read. */
type LinkQueryValue = z.infer<typeof LinkQuery>;

/**
 * The `/accounts` routes: sign-up, sign-in, the signed-in profile, and the
 * forgot/reset and verification flows.
 *
 * The composition registers the password-route limiter under
 * `ACCOUNTS_RATE_LIMIT`; `@UseMiddleware` runs it before the body validator,
 * the order the functional routes listed the two in.
 */
@Controller('/accounts')
@Inject(
  ACCOUNTS_DIRECTORY,
  ACCOUNTS_PASSWORD_HASHER,
  CAPABILITIES.RUNTIME,
  CAPABILITIES.ACCOUNT_FLOWS,
  CAPABILITIES.AUTH,
  CAPABILITIES.AUTH_SESSION,
)
export class AccountsController {
  constructor(
    private readonly accounts: AccountsStore,
    private readonly hasher: PasswordHasher,
    private readonly runtime: IRuntimeServices,
    private readonly accountFlows: IAccountFlows,
    private readonly auth: IAuthService,
    private readonly authSession: IAuthSessionService,
  ) {}

  /**
   * Creates an account and mails its verification link.
   *
   * @param body - The validated sign-up body
   * @param ctx - Request context
   * @returns 201 with the new account
   * @throws A `409 Conflict` when the address is already taken
   */
  @Post('/sign-up')
  @UseMiddleware(ACCOUNTS_RATE_LIMIT)
  @ValidateBody(SignUpBody)
  @Params(Body<SignUpBodyValue>(), Ctx())
  async signUp(body: SignUpBodyValue, ctx: IRequestContext): Promise<HandlerResult> {
    const { email, password } = body;
    // Hashed before the duplicate check, so a taken address answers no
    // faster than a free one.
    const user = this.accounts.create({
      id: this.runtime.uuid(),
      email,
      passwordHash: await this.hasher.hash(password),
    });
    if (user === null) throw conflict('An account with that email address already exists.');
    // Mails a verification link; the address is not verified yet.
    const verification = await this.accountFlows.sendEmailVerification(user.id);
    return ctx.response.status(201).json({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      verification,
    });
  }

  /**
   * Signs in with a password and sets the session cookie.
   *
   * @param body - The validated sign-in body
   * @param ctx - Request context
   * @returns 200 with the sign-in status and the account
   * @throws A `401` when the credentials do not match
   */
  @Post('/sign-in')
  @UseMiddleware(ACCOUNTS_RATE_LIMIT)
  @ValidateBody(SignInBody)
  @Params(Body<SignInBodyValue>(), Ctx())
  async signIn(body: SignInBodyValue, ctx: IRequestContext): Promise<HandlerResult> {
    const { email, password, remember } = body;
    const principal = await this.auth.verifyCredentials(
      { identifier: email, secret: password },
      ctx.request,
    );
    if (principal === null) throw unauthorized('Invalid email or password.');
    // `remember: true` writes Max-Age=<rememberMaxAge> on the session
    // cookie; `false` leaves it a browser-session cookie.
    const outcome = await this.authSession.signIn(ctx, principal, {
      methods: ['pwd'],
      remember: remember ?? false,
    });
    const user = this.accounts.findUserById(principal.id);
    return ctx.response.json({
      status: outcome.status,
      user:
        user === undefined
          ? null
          : { id: user.id, email: user.email, emailVerified: user.emailVerified },
    });
  }

  /**
   * The signed-in profile.
   *
   * @param ctx - Request context
   * @returns 200 with the profile
   * @throws A `401` when no session is presented
   */
  @Get('/me')
  @UseGuards(requireAuth())
  @Params(Ctx())
  me(ctx: IRequestContext): HandlerResult {
    const principal = ctx.request.user;
    if (principal === undefined) throw unauthorized('Sign in first.');
    const user = this.accounts.findUserById(principal.id);
    return ctx.response.json({
      id: principal.id,
      email: user?.email ?? null,
      emailVerified: user?.emailVerified ?? false,
    });
  }

  /**
   * Asks for a reset link.
   *
   * @param body - The validated forgot-password body
   * @param ctx - Request context
   * @returns 202 whether or not the address names an account
   */
  @Post('/forgot-password')
  @UseMiddleware(ACCOUNTS_RATE_LIMIT)
  @ValidateBody(ForgotPasswordBody)
  @Params(Body<ForgotPasswordBodyValue>(), Ctx())
  async forgotPassword(
    body: ForgotPasswordBodyValue,
    ctx: IRequestContext,
  ): Promise<HandlerResult> {
    // Answers 202 whether or not the address names an account; the call
    // itself resolves either way, and mails the link after it.
    await this.accountFlows.requestPasswordReset(body.email);
    return ctx.response.status(202).json({ status: 'accepted' });
  }

  /**
   * Redeems a reset link, as JSON or as the mailed form post.
   *
   * @param body - The validated reset body
   * @param ctx - Request context
   * @returns 200 with `reset` once; otherwise 400 with the outcome
   */
  @Post('/reset-password')
  @ValidateBody(ResetPasswordBody, { forms: true })
  @Params(Body<ResetPasswordBodyValue>(), Ctx())
  async resetPassword(body: ResetPasswordBodyValue, ctx: IRequestContext): Promise<HandlerResult> {
    const { token, password } = body;
    const outcome = await this.accountFlows.resetPassword(token, password);
    return outcome.status === 'reset'
      ? ctx.response.json({ status: 'reset' })
      : ctx.response.status(400).json({ status: outcome.status });
  }

  /**
   * Redeems a verification link posted as JSON.
   *
   * @param body - The validated verify-email body
   * @param ctx - Request context
   * @returns 200 with the outcome once or already-verified; otherwise 400
   */
  @Post('/verify-email')
  @ValidateBody(VerifyEmailBody)
  @Params(Body<VerifyEmailBodyValue>(), Ctx())
  async verifyEmail(body: VerifyEmailBodyValue, ctx: IRequestContext): Promise<HandlerResult> {
    const outcome = await this.accountFlows.verifyEmail(body.token);
    return outcome.status === 'verified' || outcome.status === 'already-verified'
      ? ctx.response.json({ status: outcome.status })
      : ctx.response.status(400).json({ status: outcome.status });
  }
}

/**
 * The token pair, and its rotation. The two routes share the `/token`
 * prefix, so they form their own controller. The refresh service is the
 * composition's lazily-built one: it resolves when `DecoratorPlugin`
 * constructs this controller, by which time the auth plugin has registered
 * the JWT capability the factory needs.
 */
@Controller('/token')
@Inject(CAPABILITIES.AUTH, REFRESH_TOKENS)
export class TokenController {
  constructor(
    private readonly auth: IAuthService,
    private readonly refreshTokens: RefreshTokenService,
  ) {}

  /**
   * Exchanges a password for an access + refresh pair.
   *
   * @param body - The validated token-exchange body
   * @param ctx - Request context
   * @returns 200 with the token pair
   * @throws A `401` when the credentials do not match
   */
  @Post('/')
  @UseMiddleware(ACCOUNTS_RATE_LIMIT)
  @ValidateBody(TokenBody)
  @Params(Body<TokenBodyValue>(), Ctx())
  async issue(body: TokenBodyValue, ctx: IRequestContext): Promise<HandlerResult> {
    const { email, password } = body;
    const principal = await this.auth.verifyCredentials(
      { identifier: email, secret: password },
      ctx.request,
    );
    if (principal === null) throw unauthorized('Invalid email or password.');
    const pair = await this.refreshTokens.issue(principal);
    return ctx.response.json(pair);
  }

  /**
   * Rotates a refresh token.
   *
   * @param body - The validated refresh body
   * @param ctx - Request context
   * @returns 200 with the rotated pair
   * @throws A `401` when the refresh token is invalid, expired or revoked
   */
  @Post('/refresh')
  @ValidateBody(RefreshBody)
  @Params(Body<RefreshBodyValue>(), Ctx())
  async refresh(body: RefreshBodyValue, ctx: IRequestContext): Promise<HandlerResult> {
    const pair = await this.refreshTokens.refresh(body.refreshToken);
    if (pair === null) {
      throw unauthorized('The refresh token is invalid, expired or has been revoked.');
    }
    return ctx.response.json(pair);
  }
}

/**
 * The two pages the mailed links open. The reset page only shows the form;
 * redeeming stays with `POST /accounts/reset-password`, which accepts the
 * form's urlencoded post as well as JSON. No CSRF middleware is configured
 * for this example, and the reset token itself is the capability the form
 * carries, so the post needs no session.
 *
 * The two pages share no path prefix, so the controller binds at the root
 * and each `@Get` names its full path.
 */
@Controller('/')
@Inject(CAPABILITIES.ACCOUNT_FLOWS)
export class AccountPagesController {
  constructor(private readonly accountFlows: IAccountFlows) {}

  /**
   * The page a verification link opens.
   *
   * @param query - The validated link query
   * @param ctx - Request context
   * @returns The page: 200 once or already-verified, otherwise 400
   */
  @Get('/verify-email')
  @ValidateQuery(LinkQuery)
  @Params(Query<LinkQueryValue>(), Ctx())
  async verifyEmail(query: LinkQueryValue, ctx: IRequestContext): Promise<HandlerResult> {
    const outcome = await this.accountFlows.verifyEmail(query.token);
    const accepted = outcome.status === 'verified' || outcome.status === 'already-verified';
    return ctx.response.status(accepted ? 200 : 400).html(verificationPage(outcome.status));
  }

  /**
   * The form a reset link opens.
   *
   * @param query - The validated link query
   * @param ctx - Request context
   * @returns The reset form
   */
  @Get('/reset-password')
  @ValidateQuery(LinkQuery)
  @Params(Query<LinkQueryValue>(), Ctx())
  resetPassword(query: LinkQueryValue, ctx: IRequestContext): HandlerResult {
    return ctx.response.html(resetFormPage(query.token));
  }
}
