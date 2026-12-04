/**
 * Real process-boundary fixture, run on Node through `tsx` exactly as the `setu`
 * binary runs: it builds a workspace through `runMain` + `nodeProcess`, so a test
 * can deliver a real SIGINT mid-build and assert the exit code and message.
 *
 * The tag is given (`--tag v1`) so the build never looks at git; the docker
 * child is whatever `docker` is on PATH, which the test replaces with a fake.
 *
 * Usage: `node --import <source hooks> --import tsx/esm workspace-build-sigint.ts <root>`
 *
 * @module
 */
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { nodeProcess, runMain } from '../../src/main.ts';

const [root] = process.argv.slice(2);
if (root === undefined) throw new Error('usage: <root>');

const runtime = createNodeRuntimeServices();
const boundary = nodeProcess();
process.exitCode = await runMain(runtime, {
  ...boundary,
  args: ['workspace', 'build', '--tag', 'v1'],
  cwd: () => root,
});
