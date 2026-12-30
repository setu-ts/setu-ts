# @setu-ts/storage-plugin — file and object storage

**Add it:** `setu add storage` wires `StoragePlugin()` in functional configs. Provides
`CAPABILITIES.STORAGE` (`IStorage`). Defaults to memory.

## Accept a multipart upload in a route

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi, IRuntimeServices, IStorage } from '@setu-ts/common';
import { createUploadMiddleware, getUploadedFile } from '@setu-ts/storage-plugin';

export function registerUploadRoutes(router: IRouterApi): void {
  router.post('/upload', {
    middleware: [createUploadMiddleware({ fieldname: 'avatar', maxSize: 5_000_000 })],
    handler: async (ctx) => {
      const file = getUploadedFile(ctx, 'avatar');
      if (!file) return ctx.response.status(400).json({ error: 'missing file' });
      const storage = ctx.services.get<IStorage>(CAPABILITIES.STORAGE);
      const key = `avatars/${ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).uuid()}`;
      await storage.put(key, file.data, { contentType: file.mimeType });
      return ctx.response.status(201).json({ key });
    },
  });
}
```

## Read an object or create a download link

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IStorage } from '@setu-ts/common';

const storage = ctx.services.get<IStorage>(CAPABILITIES.STORAGE);
const bytes = await storage.get('avatars/user-1');
const url = await storage.getSignedUrl('avatars/user-1', { expiresIn: 3600 });
```

## Behaviour the types do not show

- `maxSize` is bytes per file and defaults to 10485760; oversized files or bodies answer 413. A
  disallowed type answers 415; too many files 400. Outages reject (503/504).
- Upload field names must match; the default `fieldname` is `'file'`. An empty field is `undefined`;
  `getUploadedFiles` returns all. The client chose `filename` and `mimeType`.
- Missing reads throw `StorageObjectNotFoundError` (404, @setu-ts/common).
- Signed URL `expiresIn` is whole seconds; S3 and B2 allow at most 604800. Local storage rejects
  signed URL requests.

## Other options

- `stat`, `list`, `getRange`, `copy` and `move` are optional on `IStorage`; call them with `!`. Pass
  a `cursor` back with the same `prefix`. `downloadName` names a signed download.
- `provider` selects local, s3, b2, gcs or azure. Cloud arms accept requestTimeoutMs.
- `allowedMimeTypes`, `maxFiles` and `maxBodyBytes` constrain upload parsing.
- `getStream` and `putStream` stream; memory buffers.
- `getSignedUploadUrl` creates direct client uploads. Memory/local/R2 refuse. B2/Azure refuse
  maxBytes, and Azure refuses contentType. Both upload methods are optional on `IStorage`.
