# @setu-ts/audit-plugin — record immutable audit events

**Add it:** `setu add audit` registers `AuditPlugin()` (memory storage), providing
`CAPABILITIES.AUDIT` (`IAuditLogger`).

## Record a completed operation

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuditLogger } from '@setu-ts/common';

const audit = ctx.services.get<IAuditLogger>(CAPABILITIES.AUDIT);
await audit.log({
  action: 'account.disable',
  resource: 'account',
  resourceId: ctx.params.id,
  result: 'success',
  before: { active: true },
  after: { active: false },
});
```

## Keep events in a file (`setu.config.ts`)

```ts
import { AuditPlugin } from '@setu-ts/audit-plugin';

export const audit = AuditPlugin({
  storage: 'file',
  options: { path: './var/log/audit.log' },
});
```

## Behaviour the types do not show

- Memory storage is the default, lost on restart; records get a runtime id and timestamp,
  deep-frozen before storage. An audit call rejects when storage fails; with log storage, a logger
  that hides its error or writes later hides the loss.
- Secrets in entries are masked by default; `redaction` replaces the list.
- File storage needs writable `runtime.fs` (else registration fails); writes serialize.
- Database storage needs an injected `options.client`; no driver loads.
- `log(entry, { scope })` inside `db.transaction(...)` writes through that unit of work (database
  storage); others reject a scope with `AuditScopeUnsupportedError`. Pass the unit of work, not the
  database service.
- `record.dataChanges` records listed entities' writes transactionally. Needs
  `CAPABILITIES.DATA_CHANGES` and `storage: 'database'`. `connection` picks a named instance.
  Per-tenant services use the default. `before: true` reads one row per watched update or delete.
  `attribute`, sync or async, attaches request data and needs runtime async context. A throw or
  invalid result fails the write.
- `bigint` stores as a decimal string, binary as base64; the MAC covers that form.
- `integrity` HMAC-signs each entry; a key is bytes or `{ secretName }` read at start, ≥32 bytes.
  `verifyAuditEntries` reports a damaged or missing stamp, never throws.

## Other options

- `storage: 'log'` uses `options.logger` or the logger capability; `options.level` defaults to info.
- `storage: 'database'` takes an `IAuditDbClient`; `options.table` defaults to `audit_logs`.
- `record.authentication: true` records sign-in, sign-in-failed and sign-out. It needs
  `CAPABILITIES.AUTH_EVENTS` (AuthPlugin with signIn). Without it, startup throws
  `AuditRecordingUnavailableError`.
