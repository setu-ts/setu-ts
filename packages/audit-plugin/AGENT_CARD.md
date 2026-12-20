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
  deep-frozen before storage; `log` never drops a write silently.
- Configured `redaction` filters `before`/`after`/`metadata` pre-freeze.
- File storage needs writable `runtime.fs` (else registration fails); writes serialize.
- Database storage needs an injected `options.client`; no driver loads.
- `log(entry, { scope })` inside `db.transaction(...)` writes through that unit of work (database
  storage); others reject a scope with `AuditScopeUnsupportedError`.
- `record.dataChanges` records listed entities' writes transactionally; needs
  `CAPABILITIES.DATA_CHANGES` and `storage: 'database'`; `connection` picks a named instance;
  per-tenant services use the default; `before: true` reads one row per watched update or delete.
  `attribute` (synchronous; the request context, `undefined` outside a request and outside the
  priority-15 onion — middleware below 15, request hooks; above 15 and the handler see it) adds an
  `audit-attribution` middleware; no `createAsyncContext` fails registration with
  `AuditAttributionUnavailableError`; a throwing, invalid, or Promise result fails the write.
- `bigint` stores as a decimal string, binary as base64; the MAC covers that form.
- `integrity` HMAC-SHA-256-signs every entry; a key is a string or `Uint8Array` of at least 32
  bytes. `verifyAuditEntries` reports a damaged or missing stamp, never throws.

## Other options

- `storage: 'log'` uses `options.logger` or the logger capability; `options.level` defaults to info.
- `storage: 'database'` takes an `IAuditDbClient`; `options.table` defaults to `audit_logs`.
- `AuditQuery`/`StoredAuditEntry` describe storage-class queries.
