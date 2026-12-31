# @setu-ts/mail-plugin — send transactional email

**Add it:** `setu add mail`. `MailPlugin()` provides `CAPABILITIES.MAIL` (`IMailer`) and
`CAPABILITIES.MAIL_EVENTS` (`IMailEventSource`). The default provider logs. The written call reads
MAIL_FROM.

## Configure a provider and a welcome template

In `setu.config.ts`:

```ts
import { MailPlugin } from '@setu-ts/mail-plugin';

export const mail = MailPlugin({
  provider: 'sendgrid',
  options: { apiKey: process.env.SENDGRID_API_KEY! },
  defaults: { from: 'no-reply@example.com' },
  templates: { welcome: { html: '<p>Hello {{ name }}</p>' } },
});
```

## Send a welcome email from a route

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IMailer, IRouterApi } from '@setu-ts/common';

export function registerWelcomeRoutes(router: IRouterApi): void {
  router.post('/welcome', {
    handler: async (ctx) => {
      const { email, name } = await ctx.request.json<{ email: string; name: string }>();
      const mailer = ctx.services.get<IMailer>(CAPABILITIES.MAIL);
      await mailer.sendTemplate('welcome', { to: email, subject: 'Welcome' }, { name });
      return ctx.response.json({ accepted: true });
    },
  });
}
```

## Behaviour the types do not show

- The sender comes from the message's `from` or `defaults.from`; with neither, sending rejects. The
  subject comes from the message, else from the template's `subject`.
- One value is one address, `ada@example.com` or `"Ada" <ada@example.com>`; pass a list for several.
- A send resolves with `messageId` and `rejected`, the addresses the server refused.
- String templates HTML-escape substituted values in `html`; `text` substitutions stay raw. Unknown
  templates or variables reject.
- Component templates require `CAPABILITIES.VIEW` at registration, and get no missing-variable
  check.
- Resolving means accepted, not delivered. An outage answers 503, or 504 when the message may have
  gone out.
- SMTP with `auth` requires encryption except on localhost; `requireTls` and `tls` change that.
- `attachments` takes bytes or UTF-8 text. Set `contentId` for inline content. Malformed fields
  throw TypeError.
- SMTP uses `nodemailer` and sockets. SES uses `@aws-sdk/client-sesv2`. Log, SES and SendGrid work
  on Workers.
- `provider` also selects `'log'`, `'smtp'` or `'ses'`, each with its own `options`.
- `interceptors` run before sending. Return a message, or false to cancel.
- Subscribe through `IMailEventSource` to sending, sent, failed and cancelled events; they carry no
  bodies. `events` sets `maxPending`, `listenerTimeoutMs` and `drainTimeoutMs`. Use `fakeMailer`
  from @setu-ts/testing in tests.
