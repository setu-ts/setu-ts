/**
 * M143d's workspace documentation claims, pinned against the documents that
 * describe them. The behavior itself is exercised by the command, renderer and
 * manifest tests; these cases fail when a documented copy drifts from it.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { MEMBER_NAME_RULE } from '../../src/workspace/manifest.ts';

const ROOT = new URL('../../../../', import.meta.url);
const cache = new Map<string, Promise<string>>();

/** Reads one repository document with whitespace normalized for prose assertions. */
async function document(path: string): Promise<string> {
  let pending = cache.get(path);
  if (pending === undefined) {
    pending = readFile(new URL(path, ROOT), 'utf8').then((text) => text.replace(/\s+/g, ' '));
    cache.set(path, pending);
  }
  return await pending;
}

describe('M143d workspace documentation claims', () => {
  it('serves gRPC at the root and exempts only served package, health and reflection paths', async () => {
    const api = await document('PUBLIC_API.md');
    expect(api).not.toContain('co-serves Connect/gRPC under `/grpc`');
    expect(api).not.toContain("GrpcPlugin({ basePath: '/grpc' })");
    expect(api).not.toContain('`/grpc/grpc.health.v1.Health/Check`');
    expect(api).not.toContain('exempts that RPC prefix');
    expect(api).toContain('`GrpcPlugin()` with no `basePath`');
    expect(api).toContain('`/grpc.health.v1.Health/Check`');
    expect(api).toContain('proto package, health and reflection paths');
  });

  it('refuses stale members.yaml and repairs it with root setu sync', async () => {
    const deployment = await document('docs/deployment.md');
    expect(deployment).not.toContain('Deploy applies `k8s/members.yaml` as written');
    expect(deployment).toContain('only when it matches the render of `setu.workspace.json`');
    expect(deployment).toContain('`deploy.readiness`');
    expect(deployment).toContain('`deploy.liveness`');
    expect(deployment).toContain('root `setu sync`');
  });

  it('reports a stopped Service Bus emulator as up with unknown reachability', async () => {
    const messaging = await document('docs/messaging-emulators.md');
    expect(messaging).not.toContain('can tell the two states apart');
    expect(messaging).toContain('`ECONNREFUSED`');
    expect(messaging).toContain("`up` with `reachable: 'unknown'`");
    expect(messaging).toContain('never `down`');
  });

  it('documents root sync, the member deploy contract, manifest name, pod Services and discoveryOptions', async () => {
    for (const path of ['docs/cli.md', 'packages/cli/README.md', 'PUBLIC_API.md']) {
      expect(await document(path), path).toContain('At a workspace root, `setu sync`');
    }
    const api = await document('PUBLIC_API.md');
    for (const field of [
      'replicas',
      'resources.cpuRequest',
      'resources.memoryRequest',
      'resources.memoryLimit',
      'readiness.path',
      'readiness.initialDelaySeconds',
      'readiness.periodSeconds',
      'liveness.path',
      'liveness.initialDelaySeconds',
      'liveness.periodSeconds',
      'healthcheck.interval',
      'healthcheck.retries',
      'healthcheck.startPeriod',
    ]) {
      expect(api, field).toContain(`\`${field}\``);
    }
    expect(api).toContain('`WorkspaceManifest.name`');
    expect(api).toContain('`WorkspaceMember.name`');
    expect(api).toContain('`discoveryOptions()`');
    expect(api).toContain('ignored and kept in `setu.workspace.json`');
  });

  it('scopes unknown deploy warnings to every command that rewrites or deploys workspace files', async () => {
    for (const path of [
      'docs/cli.md',
      'docs/deployment.md',
      'PUBLIC_API.md',
      'docs/upgrading.md',
      'CHANGELOG.md',
    ]) {
      const text = await document(path);
      expect(text, path).toContain(
        'one warning per unknown key, per run, from the commands that rewrite or deploy workspace files',
      );
      for (const command of [
        '`setu sync`',
        '`setu generate app`',
        '`setu workspace ports --reallocate`',
        '`setu workspace broker`',
        '`setu workspace rpc`',
        '`setu workspace build`',
        '`setu workspace deploy`',
        '`setu devtool enable`',
        '`setu add` when it rewrites them',
      ]) {
        expect(text, `${path}: ${command}`).toContain(command);
      }
    }
  });

  it('documents that a memory request may not exceed its effective memory limit', async () => {
    for (const path of ['docs/cli.md', 'docs/deployment.md', 'PUBLIC_API.md']) {
      expect(await document(path), path).toContain('at most the effective `resources.memoryLimit`');
    }
    for (const path of ['docs/upgrading.md', 'CHANGELOG.md']) {
      expect(await document(path), path).toContain(
        'a memory request may not exceed its effective memory limit',
      );
    }
  });

  it('documents a Deployment and two Services per member', async () => {
    for (const path of ['docs/cli.md', 'docs/deployment.md', 'PUBLIC_API.md']) {
      const text = await document(path);
      expect(text.toLowerCase(), path).toContain('a deployment and two services per member');
      expect(text, path).toContain('`<member>-pods`');
    }
  });

  it('documents standalone Compose names and the add warning', async () => {
    for (const path of ['CHANGELOG.md', 'docs/upgrading.md']) {
      const text = await document(path);
      expect(text, path).toContain('standalone');
      expect(text, path).toContain('`docker/compose.yaml`');
      expect(text, path).toContain('`name: <slug>`');
      expect(text, path).toContain(
        'shows no top-level name: line; unless it names its project another way, add this near the top',
      );
    }
  });

  it('scopes instrumentation regeneration to workspace members and names every writer', async () => {
    const upgrading = await document('docs/upgrading.md');
    expect(upgrading).toContain('standalone project');
    expect(upgrading).toContain('by hand');
    for (const writer of [
      '`setu generate app`',
      '`setu adopt`',
      '`setu workspace ports --reallocate`',
      '`devtool enable`',
      'root `setu sync`',
    ]) {
      expect(upgrading, writer).toContain(writer);
    }
  });

  it('removes old Service Bus orphans under the old Compose project name', async () => {
    for (const path of ['CHANGELOG.md', 'docs/upgrading.md']) {
      const text = await document(path);
      expect(text, path).toContain('docker compose -p setu-workspace down --remove-orphans');
      expect(text, path).not.toContain('docker compose up --remove-orphans');
    }
  });

  it('does not describe hand-edited members.yaml as deploy input', async () => {
    for (const path of ['docs/deployment.md', 'packages/cli/README.md']) {
      expect(await document(path), path).not.toContain('a hand-edited one');
    }
  });

  it('documents all three interruption lines and the shared SIGINT runner', async () => {
    for (const path of ['CHANGELOG.md', 'docs/upgrading.md']) {
      const text = await document(path);
      expect(text, path).toContain('Interrupted while building; nothing was applied.');
      expect(text, path).toContain('Interrupted after building <members>; nothing was applied.');
      expect(text, path).toContain(
        'Interrupted while applying; run the same `setu workspace deploy` command again, with the same options, to finish.',
      );
      expect(text, path).toContain('Interrupted while applying to context <name>;');
      expect(text, path).toContain(
        'again with `--context=<name>` and the same options, to finish.',
      );
      expect(text, path).toContain('`createCommandRunner`');
      expect(text, path).toContain("killSignal: 'SIGINT'");
      expect(text, path).toContain('any CLI command');
    }
  });

  it('distinguishes the manual SQL Edge recipe from the generated SQL Server stack', async () => {
    const messaging = await document('docs/messaging-emulators.md');
    expect(messaging).toContain('manual recipe');
    expect(messaging).toContain('Azure SQL Edge');
    expect(messaging).toContain('mcr.microsoft.com/mssql/server:2022-CU28-ubuntu-22.04');
    const serverless = await document('docs/serverless.md');
    expect(serverless).toContain('manual');
    expect(serverless).toContain('generated stack');
  });

  it('documents the combined Compose and Docker slug grammar', async () => {
    for (const path of ['CHANGELOG.md', 'docs/upgrading.md', 'PUBLIC_API.md']) {
      const text = await document(path);
      expect(text, path).toContain('single `_`');
      expect(text, path).toContain('double `__`');
      expect(text, path).toContain('trailing separators');
      expect(text, path).toContain('refused rather than re-slugged');
    }
  });

  it('documents every deploy field bound and refusal', async () => {
    const api = await document('PUBLIC_API.md');
    for (const claim of [
      '1 through 2147483647',
      'one to three decimals',
      'with no exponent',
      'whole number of thousandths (at least `1m`), at most 2^63-1 cores',
      'a whole number of bytes up to 2^63-1',
      '`periodSeconds` is at least 1',
      '`initialDelaySeconds` is at least 0',
      '`retries` is at least 1',
      '`invalid-deploy-setting`',
      'ignored and kept in `setu.workspace.json`',
    ]) {
      expect(api, claim).toContain(claim);
    }
    for (const path of ['docs/cli.md', 'docs/deployment.md', 'docs/upgrading.md', 'CHANGELOG.md']) {
      const text = await document(path);
      expect(text, path).not.toContain('signed decimal');
      expect(text, path).toContain('2147483647');
    }
  });

  it('documents the member-name refusal exit codes for each entry point', async () => {
    const api = await document('PUBLIC_API.md');
    expect(api).toContain(
      'Refused on read (exit `1`), and by `generate app` and `adopt` as a usage error (exit `2`).',
    );
  });

  it('keeps the upgrade probe bounds out of a rendered list and states the NATS literal limit', async () => {
    const upgrading = await document('docs/upgrading.md');
    expect(upgrading).toContain(
      '`periodSeconds` and healthcheck `retries` are integers from 1 through 2147483647',
    );
    expect(upgrading).toContain(
      'and only string literals in them; a topic held in a constant or built at run time is not',
    );
    const raw = await readFile(new URL('docs/upgrading.md', ROOT), 'utf8');
    const deployNote = raw.slice(raw.indexOf('**Workspaces carry'), raw.indexOf('Deploy compares'));
    expect(deployNote).not.toMatch(/^\d+\./m);
  });

  it('uses the measured data-endpoint mechanism for the unconfigured Service Bus probe', async () => {
    const messaging = await document('docs/messaging-emulators.md');
    expect(messaging).not.toContain('administration endpoint has no TLS listener');
    expect(messaging).toContain('administration client addresses the AMQP data endpoint');
    expect(messaging).toContain('cannot answer administration calls');
  });

  it('describes deploy drift as the refusal reached before image and placeholder checks', async () => {
    const readme = await document('packages/cli/README.md');
    expect(readme).toContain("does not match the manifest's render; run `setu sync`");
    expect(readme).not.toContain('is refused, with the lines to add');
  });

  it('describes workspace-root regeneration in every sync synopsis', async () => {
    for (const path of ['PUBLIC_API.md', 'docs/cli.md', 'packages/cli/README.md']) {
      expect(await document(path), path).toContain('workspace files');
    }
    const api = await document('PUBLIC_API.md');
    expect(api).toContain('rewrite CLI-managed barrels and workspace files');
    expect(api).toContain('print the project or workspace files it would write');
  });

  it('documents the member-name rule for the pods Service', async () => {
    const api = await document('PUBLIC_API.md');
    expect(api).toContain(MEMBER_NAME_RULE);
  });

  it("documents adopt's move/write overlap refusal", async () => {
    for (const path of ['CHANGELOG.md', 'docs/upgrading.md', 'packages/cli/README.md']) {
      const text = await document(path);
      expect(text, path).toContain('move/write overlap');
      expect(text, path).toContain('exit 1');
      expect(text, path).toContain('writing nothing');
      expect(text, path).toContain("Move or rename the project's file");
      expect(text, path).toContain('dry run');
    }
  });

  it('accepts Deno formatting-only members.yaml changes but refuses semantic edits', async () => {
    for (const path of ['docs/deployment.md', 'PUBLIC_API.md']) {
      const text = await document(path);
      expect(text, path).toContain('formatting-only');
      expect(text, path).toContain('semantic edit');
    }
  });

  it('checks logical and physical member paths without refusing an ancestor link', async () => {
    const upgrading = await document('docs/upgrading.md');
    expect(upgrading).toContain('logical working directory');
    expect(upgrading).toContain('physical `--dir` target');
    expect(upgrading).toContain('ancestor above the workspace');
  });
});
