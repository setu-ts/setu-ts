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

## Keep events in a file — `setu.config.ts`:

```ts
export const audit = AuditPlugin({
  storage: 'file',
  options: { path: './var/log/audit.log' },
});
```

## Behaviour the types do not show

- Memory storage is the default, lost on restart; each record gets a runtime id and timestamp,
  deep-frozen before storage; `log` never silently discards a storage failure.
- Configured `redaction` filters `before`/`after`/`metadata` before freezing.
- File storage needs writable `runtime.fs` (else registration fails); writes serialize.
- Database storage needs an injected `options.client`; no driver loads.
- `log(entry, { scope })` inside `db.transaction(...)` writes through that unit of work on database
  storage; others reject a scope with `AuditScopeUnsupportedError`.
- `record.dataChanges` records listed entities' writes in their own transaction; needs
  `CAPABILITIES.DATA_CHANGES` and `storage: 'database'`; `connection` picks a named instance;
  per-tenant services record only from the default; `before: true` adds one read per watched
  update/delete. `attribute` (synchronous; the request context, or `undefined` for work not started
  from a request) adds one global `audit-attribution` middleware; no `createAsyncContext` fails
  registration with `AuditAttributionUnavailableError`; a throwing, invalid, or Promise-returning
  hook fails the write and rolls it back.
- `bigint` stores as a decimal string, binary as base64; the MAC covers that form.
- `integrity` HMAC-SHA-256-signs every entry; a key is a string or `Uint8Array` of at least 32 bytes
  (checked by `AuditPlugin`/`AuditService`). `verifyAuditEntries` reports a damaged or missing
  stamp, never throws.

## Other options

- `storage: 'log'` uses `options.logger` or the logger capability; `options.level` defaults to info.
- `storage: 'database'` takes an `IAuditDbClient`; `options.table` defaults to `audit_logs`.
- `AuditQuery`/`StoredAuditEntry` describe queries on the exported storage classes.
