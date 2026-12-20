/**
 * The two HTML pages the mailed links open: the verification result, and the
 * reset form.
 *
 * @module
 */

/** The sentence shown for each verification outcome. */
const VERIFICATION_MESSAGES: Readonly<Record<string, string>> = {
  verified: 'Your email address is verified. You can sign in now.',
  'already-verified': 'Your email address was already verified.',
  invalid: 'This verification link is not valid.',
  expired: 'This verification link has expired.',
};

/**
 * The page a verification link answers with.
 *
 * @param status - The flow's outcome
 * @returns The HTML document
 */
export function verificationPage(status: string): string {
  const message = VERIFICATION_MESSAGES[status] ?? 'This verification link is not valid.';
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Email verification</title></head>
  <body>
    <h1>Email verification</h1>
    <p data-status="${status}">${message}</p>
  </body>
</html>`;
}

/**
 * The form a reset link answers with. It posts the token it was opened with
 * and the new password to the reset route, as a urlencoded form.
 *
 * The token is interpolated only after the link query validated it against
 * `[A-Za-z0-9_.-]`, so it cannot leave the attribute.
 *
 * @param token - The token from the link
 * @returns The HTML document
 */
export function resetFormPage(token: string): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Reset your password</title></head>
  <body>
    <h1>Reset your password</h1>
    <form method="post" action="/accounts/reset-password">
      <input type="hidden" name="token" value="${token}">
      <label for="password">New password</label>
      <input id="password" name="password" type="password" minlength="8" maxlength="1024" required>
      <button type="submit">Reset password</button>
    </form>
  </body>
</html>`;
}
