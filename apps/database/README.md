# Database example

This app uses `DatabasePlugin({ type: 'memory' })`, so it has no database service prerequisite. Its
routes create, read, and update a note through the public repository interface. The smoke check also
opens a transaction, writes a row, throws, and confirms that the rollback leaves the row count
unchanged.

<!-- version:history -->

The example also shows the 0.14.0 write-layer features:

- **Nested transactions** — `POST /notes/rollback-check` runs an inner `db.transaction` that fails
  and whose failure the outer work catches; the joined transaction is rollback-only anyway, so the
  route answers 500 and neither row exists. The 500 is the framework's masked answer to
  `TransactionRollbackOnlyError`, which carries no status hint — a programmer error, not a status to
  copy.
- **Data-change hooks** — `notes.locked-note-guard.ts` subscribes in `onInit` to the notes entity
  with `before: true` and refuses any write whose text starts with `locked:`: the listener runs
  inside the write's own transaction, its `409 Conflict` rejection propagates unchanged to the
  client, and the write rolls back, so nothing is stored.
- **Write stamps** — `DatabasePlugin({ stamps: { entities: ['notes'] } })` sets `createdAt` and
  `updatedAt` on create, and an update refreshes only `updatedAt`.
- **Automatic audit with integrity** —
  `AuditPlugin({ storage: 'database', record: { dataChanges: { entities: ['notes'] } }, integrity })`
  records each notes write inside the write's own transaction, over the same memory database, signed
  with an HMAC-SHA-256 key. `GET /audit/verify` returns `verifyAuditEntries(...)`: `valid: true`
  until a stored row is edited, then a `mac-mismatch` failure for the tampered row.

```bash
pnpm --dir apps/database run start
pnpm --dir apps/database run smoke
```

Read the [example deep dive](../../docs/examples.md#database) for the concept and source
walkthrough, and [database transactions](../../docs/database-transactions.md) for the transaction,
hook and stamp semantics.
