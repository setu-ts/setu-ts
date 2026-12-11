# @setu-ts/audit-plugin — record immutable audit events

**Add it:** `setu add audit` adds and registers `AuditPlugin()` with in-memory storage. It provides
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

## Keep events in a file

Replace the registration in `setu.config.ts`:

```ts
import { AuditPlugin } from '@setu-ts/audit-plugin';

export const audit = AuditPlugin({
  storage: 'file',
  options: { path: './var/log/audit.log' },
});
```

## Behaviour the types do not show

- Memory storage is the default, lost on restart.
- Each record gets a runtime id and timestamp, deep-frozen before storage.
- `log` propagates storage failures; it never silently discards a write.
- Configured `redaction` filters `before`, `after` and `metadata` before freezing.
- File storage requires writable `runtime.fs`; registration fails when absent, and writes are
  serialized read-modify-write.
- Database storage requires an injected `options.client`; no driver loads automatically.
- `log(entry, { scope })` inside `db.transaction(...)` writes through that unit of work on database
  storage; memory, log and file storage reject a scope with `AuditScopeUnsupportedError`.
- `record.dataChanges` records listed entities' writes in their own transaction; needs
  `CAPABILITIES.DATA_CHANGES` and `storage: 'database'`. `connection` picks a named database plugin
  instance; per-tenant services record only from the default. `before: true` adds one read per
  watched update and delete.
- `bigint` stores as a decimal string, binary as base64, in `before`/`after`/`metadata`; the MAC
  covers that form.
- `integrity` HMAC-SHA-256-signs every entry; a key is a string or `Uint8Array` of at least 32
  bytes, checked by `AuditPlugin` and `AuditService`. A forged entry is detected by anyone with the
  key. `verifyAuditEntries` reports a damaged or missing stamp, never throws.

## Other options

- `storage: 'log'` uses `options.logger` or the logger capability; `options.level` defaults to info.
- `storage: 'database'` takes an `IAuditDbClient`; `options.table` defaults to `audit_logs`.
- `AuditQuery` and `StoredAuditEntry` describe queries on the exported storage classes.
