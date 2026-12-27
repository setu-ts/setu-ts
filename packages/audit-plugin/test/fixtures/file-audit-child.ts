import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { FileAuditStorage } from '../../src/index.ts';

const [, , path, prefix] = process.argv;
if (path === undefined || prefix === undefined)
  throw new Error('Supply a trail path and entry prefix.');
const storage = new FileAuditStorage({ fs: createNodeRuntimeServices().fs!, path });
await Promise.all(
  Array.from({ length: 200 }, (_, timestamp) =>
    storage.append({
      id: `${prefix}-${timestamp}`,
      timestamp,
      action: 'read',
      resource: 'record',
      result: 'success',
    }),
  ),
);
