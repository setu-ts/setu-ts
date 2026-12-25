# @setu-ts/mail-plugin — send transactional email

**Add it:** `setu add mail`. `MailPlugin()` provides `CAPABILITIES.MAIL` (`IMailer`) and
`CAPABILITIES.MAIL_EVENTS` (`IMailEventSource`). The default provider logs. The call it writes reads
the sender from MAIL_FROM.

## Configure a provider and a welcome template

Use this registration in `setu.config.ts`:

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

- The sender comes from the message's `from` or `defaults.from`; neither present means sending
  rejects. Templates supply bodies only: the message still needs `subject`.
- String templates HTML-escape substituted values in `html`; `text` substitutions stay raw. Unknown
  template names or missing placeholder variables reject.
- Component templates require `CAPABILITIES.VIEW` at registration; an absent provider fails startup.
  Their data is passed as props without the string arm's missing-variable check.
- Sending resolves when the provider accepts the message, not on delivery. An outage answers 503, or
  504 when the message may have gone out.
- `attachments` takes bytes or UTF-8 text. Set `contentId` for inline content. Invalid headers or
  malformed recipient/attachment lists throw TypeError.
- SMTP uses `nodemailer` and sockets. SES uses `@aws-sdk/client-sesv2`. Log, SES and SendGrid work
  on Workers.
- `provider` also selects `'log'`, `'smtp'` or `'ses'`; `send` sends an untemplated message.
- `interceptors` run before sending. Return a message or false to cancel. Other returns throw
  TypeError.
- Resolve `IMailEventSource` from @setu-ts/common and subscribe to sending, sent, failed and
  cancelled events. Events carry envelopes without bodies or attachment bytes. `events` sets
  `maxPending`, `listenerTimeoutMs` and `drainTimeoutMs`. Use `fakeMailer` from @setu-ts/testing in
  tests.
