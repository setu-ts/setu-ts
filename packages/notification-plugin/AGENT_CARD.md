# @setu-ts/notification-plugin — fan out notifications across channels

**Add it:** `setu add notification`. `NotificationPlugin` provides `CAPABILITIES.NOTIFICATION`
(`INotifier`). A store channel adds `CAPABILITIES.NOTIFICATION_INBOX` (`INotificationInbox`).
Register mail first when using the mail channel.

## Send a notification and inspect each outcome

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { INotifier, IRouterApi } from '@setu-ts/common';

export function registerNoticeRoutes(router: IRouterApi): void {
  router.post('/notices', {
    handler: async (ctx) => {
      const { email, body } = await ctx.request.json<{ email: string; body: string }>();
      const notifier = ctx.services.get<INotifier>(CAPABILITIES.NOTIFICATION);
      const results = await notifier.sendSettled!({
        channels: ['email'], to: { email }, subject: 'Account update', body,
      });
      return ctx.response.json(results);
    },
  });
}
```

## Require every requested channel to succeed

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { INotifier } from '@setu-ts/common';

const notifier = ctx.services.get<INotifier>(CAPABILITIES.NOTIFICATION);
await notifier.send({
  channels: ['email'], to: { email: 'ada@example.com' },
  subject: 'Deployment complete', body: 'The new version is live.',
});
```

## Behaviour the types do not show

- Channel keys are your own names; `provider` selects the delivery. Unknown channels fail.
- `send` waits for all channels, then throws an `AggregateError`; only outages answer 503 or 504.
- `sendSettled` returns results in requested channel order without rejecting. Retry only failed
  ones.
- Email uses the mail capability, `to.email` and plain text `body`. `from: { email }`, one address,
  overrides the mail plugin's sender. SMS sends `body` only.
- Configure one channel with `{ provider: 'store', store }` and send to `to.user`. Use
  `MemoryNotificationStore` or `createDatabaseNotificationStore` from @setu-ts/database-plugin.

## Other options

- twilio, slack and fcm sends give up after `options.requestTimeoutMs` (default 15000 ms) and may
  still be delivered.
- `'twilio'` reads `to.phone` and requires `accountSid`, `authToken` and `from` in `options`.
- `'slack'` requires `options.webhookUrl` and bolds `subject` first; `'fcm'` reads `to.token` and
  uses `subject` as its title. `options.privateKey` (PKCS#8, 2048 bits or more) is read at start.
- Resolve `INotificationInbox` from @setu-ts/common for `list(recipient, options)` (unreadOnly,
  limit, cursor), `countUnread` and `markRead`. Factory stores are ready after startup. Use
  `fakeNotifier` from @setu-ts/testing in tests.

<!-- card-allow: AggregateError -->
