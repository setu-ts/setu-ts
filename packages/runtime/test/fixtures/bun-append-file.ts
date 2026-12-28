import { chmod, lstat, readFile, stat, symlink } from 'node:fs/promises';
import { createBunRuntimeServices } from '../../src/adapters/bun/bun-runtime.ts';

const path = process.argv[2];
if (path === undefined) throw new Error('Supply a file path.');
const fs = createBunRuntimeServices().fs!;
const encoder = new TextEncoder();
await fs.appendFile!(path, encoder.encode('first\n'));
if ((await readFile(path, 'utf8')) !== 'first\n') throw new Error('Expected the created file.');
await chmod(path, 0o600);
await fs.appendFile!(path, encoder.encode('second\n'));
const link = `${path}.link`;
await symlink(path, link);
await fs.appendFile!(link, encoder.encode('third\n'));
if (!(await lstat(link)).isSymbolicLink()) throw new Error('Expected the symbolic link.');
if (((await stat(path)).mode & 0o777) !== 0o600) throw new Error('Expected mode 600.');
if ((await readFile(path, 'utf8')) !== 'first\nsecond\nthird\n') {
  throw new Error('Expected the three appended lines.');
}
