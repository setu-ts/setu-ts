import {
  Form,
  redirect,
  useActionData,
  useFormAction,
  useLoaderData,
  useNavigation,
} from 'react-router';

import { CAPABILITIES } from '@setu-ts/common';
import { getService, servicesContext } from '@setu-ts/react-router-plugin';

import { Button } from '~/components/ui/button.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getCsrfToken, getSession } from '~/server/session.server.ts';

export function meta() {
  return [{ title: 'Sign in' }];
}

/**
 * Hands the form its CSRF token.
 *
 * The token comes from the session, placed on the request context by
 * `setu.config.ts`. A progressive-enhancement `<Form>` cannot set a custom
 * header, which is why the synchronizer-token strategy — not the stateless
 * Origin check — is what guards this action.
 */
export function loader({ context }: { context: AppLoadContext }) {
  // Not `?? ''`: an absent token means the wiring is broken, and a form posting
  // an empty token would fail the check at submit time instead of here.
  return { csrfToken: getCsrfToken(context) };
}

// Replace this placeholder sign-in action and its warning when you add a credential check.
let warnedAboutPlaceholder = false;

/**
 * Handles the sign-in post.
 *
 * The CSRF token is NOT checked here: the session plugin's form-CSRF
 * middleware runs at priority 325, before this route is ever reached, and
 * answers 403 on a missing or mismatched token. So this action only runs for a
 * request that already passed the check.
 *
 * The session write is what makes the login stick — the plugin commits the
 * session onto the response after the handler returns, so the redirect below
 * carries the updated cookie.
 */
export async function action({ request, context }: { request: Request; context: AppLoadContext }) {
  const form = await request.formData();
  const email = String(form.get('email') ?? '');

  // Replace with a real credential check through a request-bound module service:
  // getService(context, <TOKEN>). See "In the full-stack template" at
  // https://setu-ts.dev/docs/auth-sign-in/.
  if (email === '') {
    return { error: 'Email is required.' };
  }

  if (import.meta.env.PROD && !warnedAboutPlaceholder) {
    warnedAboutPlaceholder = true;
    try {
      if (context.get(servicesContext)?.has(CAPABILITIES.LOGGER)) {
        getService(context, CAPABILITIES.LOGGER).warn(
          'Placeholder sign-in accepts any password. Replace the login action with a credential check.',
        );
      }
    } catch {
      // Logging does not change the sign-in response.
    }
  }

  const session = getSession(context);
  // Rotate against session fixation before recording the signed-in user.
  session.regenerate();
  session.set('userEmail', email);

  return redirect('/products');
}

export default function LoginRoute() {
  const { csrfToken } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const formAction = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = navigation.formAction === formAction;

  return (
    <Form method="post" className="grid gap-4">
      {actionData?.error ? (
        <p role="alert" className="text-sm text-destructive">
          {actionData.error}
        </p>
      ) : null}
      <input type="hidden" name="_csrf" value={csrfToken} />
      <label className="grid gap-2 text-sm font-medium">
        Email
        <input
          type="email"
          name="email"
          autoComplete="username"
          required
          className="h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs"
        />
      </label>
      <label className="grid gap-2 text-sm font-medium">
        Password
        <input
          type="password"
          name="password"
          autoComplete="current-password"
          required
          className="h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs"
        />
      </label>
      <Button type="submit" disabled={submitting}>
        {submitting ? 'Signing in…' : 'Sign in'}
      </Button>
    </Form>
  );
}
