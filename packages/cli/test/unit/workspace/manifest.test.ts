import { VERSION } from '../../../src/version.ts';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import {
  allocatePort,
  isMemberName,
  isUsablePort,
  manifestProblemDetail,
  MAX_PORT,
  MIN_PORT,
  readWorkspaceManifest,
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
  workspaceProjectSlug,
  workspaceProjectSlugOf,
  type WorkspaceDeploySettings,
  type WorkspaceManifest,
} from '../../../src/workspace/manifest.ts';
import { escapeName } from '../../../src/utils/names.ts';
import { readBoundedManifest } from '../../../src/utils/symlinked-member.ts';

/**
 * Seeds a workspace root holding the given manifest text.
 *
 * @param contents - The manifest file's contents
 * @returns A fake filesystem rooted at `/ws`
 */
function workspace(contents: string) {
  return createFakeFs({ [`/ws/${WORKSPACE_MANIFEST}`]: contents });
}

describe('readWorkspaceManifest', () => {
  it('reads a well-formed manifest', async () => {
    const fs = workspace(
      renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
    );
    const result = await readWorkspaceManifest(fs, '/ws');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.basePort).toBe(3000);
    expect(result.manifest.members).toEqual([{ name: 'orders', port: 3000 }]);
  });

  it('keeps the original decoding of a leading UTF-8 BOM', async () => {
    const source = '{"version":2,"name":"ws","runtime":"node","basePort":3000,"members":[]}';
    const result = await readWorkspaceManifest(workspace(source), '/ws');
    expect(result.ok).toBe(true);
    expect(await readWorkspaceManifest(workspace(`\uFEFF${source}`), '/ws')).toEqual(result);
    expect(await readWorkspaceManifest(workspace(`\uFEFF\uFEFF${source}`), '/ws')).toEqual({
      ok: false,
      problem: { kind: 'malformed' },
    });
  });

  it('names and escapes a manifest refused as a symbolic link', async () => {
    const dir = '/ws\nspoof';
    const path = `${dir}/${WORKSPACE_MANIFEST}`;
    const fs = {
      ...createFakeFs({ [path]: '{}' }),
      readRegularFile(target: string, limit: number) {
        expect(target).toBe(path);
        expect(limit).toBe(1024 * 1024);
        return Promise.reject(
          new Error(`${target}: is a symbolic link; Setu does not read through links`),
        );
      },
    };
    expect(await readWorkspaceManifest(fs, dir)).toEqual({
      ok: false,
      problem: {
        kind: 'unreadable',
        message: `Cannot read ${escapeName(path)}: is a symbolic link; Setu does not read through links`,
      },
    });
    expect(await readBoundedManifest(fs, dir)).toBeUndefined();
  });

  const boundedRefusals = [
    {
      name: 'oversized',
      setup: () => workspace(' '.repeat(1024 * 1024 + 1)),
      reason: 'expected a regular file at most 1 MiB',
    },
    {
      name: 'non-regular',
      setup: () => createFakeFs({ [`/ws/${WORKSPACE_MANIFEST}/child`]: '' }),
      reason: 'expected a regular file at most 1 MiB',
    },
    {
      name: 'invalid UTF-8',
      setup: async () => {
        const fs = createFakeFs();
        await fs.writeFile(`/ws/${WORKSPACE_MANIFEST}`, new Uint8Array([0xff]));
        return fs;
      },
      reason: 'is not valid UTF-8',
    },
  ];

  it.each(boundedRefusals)('reports a $name manifest as unreadable', async ({ setup, reason }) => {
    const fs = await setup();
    const result = await readWorkspaceManifest(fs, '/ws');
    expect(result).toEqual({
      ok: false,
      problem: { kind: 'unreadable', message: `Cannot read /ws/${WORKSPACE_MANIFEST}: ${reason}` },
    });
    expect(await readBoundedManifest(fs, '/ws')).toBeUndefined();
  });

  it('reports a bounded read rejection that is not an Error', async () => {
    const fs = {
      ...createFakeFs(),
      readRegularFile: () => Promise.reject('read refused'),
    };
    expect(await readWorkspaceManifest(fs, '/ws')).toEqual({
      ok: false,
      problem: {
        kind: 'unreadable',
        message: `Cannot read /ws/${WORKSPACE_MANIFEST}: read refused`,
      },
    });
  });

  it('reads dependency metadata only when every named sibling exists', async () => {
    const fs = workspace(
      renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [
          { name: 'orders', port: 3000 },
          { name: 'billing', port: 3001, dependsOn: ['orders'] },
        ],
      }),
    );
    const result = await readWorkspaceManifest(fs, '/ws');
    expect(result.ok).toBe(true);

    const invalid = workspace(
      JSON.stringify({
        version: WORKSPACE_VERSION,
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'billing', port: 3001, dependsOn: ['orders'] }],
      }),
    );
    const refused = await readWorkspaceManifest(invalid, '/ws');
    expect(refused.ok).toBe(false);
  });

  // "Not a workspace" and "this workspace is broken" need different advice, so
  // the two are reported distinctly rather than as one failure.
  it('reports an absent manifest as absent, not malformed', async () => {
    const result = await readWorkspaceManifest(createFakeFs(), '/ws');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('absent');
  });

  it('reports malformed JSON', async () => {
    const result = await readWorkspaceManifest(workspace('{ not json'), '/ws');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  it('reports a JSON value that is not an object', async () => {
    const result = await readWorkspaceManifest(workspace('[]'), '/ws');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  it('reports a null document', async () => {
    const result = await readWorkspaceManifest(workspace('null'), '/ws');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  it('reports a missing version', async () => {
    const result = await readWorkspaceManifest(workspace('{"basePort":3000,"members":[]}'), '/ws');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  // A version this CLI does not know must never be read with a guessed shape.
  it('reports an unsupported version, carrying the number', async () => {
    const result = await readWorkspaceManifest(
      workspace('{"version":99,"basePort":3000,"members":[]}'),
      '/ws',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('unsupported-version');
    if (result.problem.kind !== 'unsupported-version') return;
    expect(result.problem.version).toBe(99);
  });

  // A fractional basePort is reported as the unusable PORT it is rather than as
  // an unreadable manifest: "this is not a readable workspace manifest" would
  // send a developer hunting for a syntax error in a file whose only problem is
  // one number.
  it('reports a non-integer basePort as an invalid port', async () => {
    const result = await readWorkspaceManifest(
      workspace(`{"version":${WORKSPACE_VERSION},"basePort":30.5,"members":[]}`),
      '/ws',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('invalid-port');
  });

  /**
   * Reads a manifest from its JSON text.
   *
   * @param text - The manifest file's contents
   * @returns The reader's result
   */
  function read(text: string) {
    return readWorkspaceManifest(workspace(text), '/ws');
  }

  it('reports a brokerUrl that is not a string', async () => {
    const result = await read(
      `{"version":${WORKSPACE_VERSION},"basePort":3000,"broker":"redis","brokerUrl":42,"members":[]}`,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  // Absent → memory: the messaging plugin's own default, stated as a choice.
  it('defaults an absent broker to memory rather than refusing', async () => {
    const result = await read(`{"version":${WORKSPACE_VERSION},"basePort":3000,"members":[]}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.broker).toBe('memory');
    expect(result.manifest.brokerUrl).toBeUndefined();
  });

  it('reads a broker and its endpoint back', async () => {
    const result = await read(
      `{"version":${WORKSPACE_VERSION},"basePort":3000,"broker":"redis",` +
        `"brokerUrl":"redis://shared:6379","members":[]}`,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.broker).toBe('redis');
    expect(result.manifest.brokerUrl).toBe('redis://shared:6379');
  });

  for (const address of [
    'redis://user:pw-value-9@shared:6379',
    'redis://shared:6379?password=pw-value-9',
    'redis://shared:6379/0?tls=true',
  ]) {
    it(`refuses a stored broker address carrying credentials or a query: ${address.split(':')[0]}`, async () => {
      const result = await read(
        `{"version":${WORKSPACE_VERSION},"basePort":3000,"broker":"redis","brokerUrl":${JSON.stringify(address)},"members":[]}`,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problem.kind).toBe('malformed');
      if (result.problem.kind !== 'malformed') return;
      expect(result.problem.detail).toContain(
        '`brokerUrl` may hold only a scheme, host, port and path',
      );
      expect(result.problem.detail).toContain('Remove it from setu.workspace.json');
      expect(result.problem.detail).toContain('REDIS_URL');
      expect(result.problem.detail).not.toContain(address);
      expect(result.problem.detail).not.toContain('pw-value-9');
    });
  }

  // Refused rather than defaulted: quietly moving every member off the bus the
  // manifest asked for would leave services that cannot reach each other.
  for (const [label, value] of [
    ['an unknown name', '"carrier-pigeon"'],
    ['a call style', '"grpc"'],
    ['a number', '42'],
  ]) {
    it(`refuses ${label} as the broker`, async () => {
      const result = await read(
        `{"version":${WORKSPACE_VERSION},"basePort":3000,"broker":${value},"members":[]}`,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problem).toEqual({
        kind: 'unknown-broker',
        broker: String(JSON.parse(value)),
      });
    });
  }

  // Only an absent field takes the default; an explicit null is refused by name.
  for (const version of [1, 2]) {
    const field = version === 1 ? 'transport' : 'broker';
    it(`refuses an explicit null ${field} in a version-${version} manifest`, async () => {
      const result = await read(
        `{"version":${version},"basePort":3000,"${field}":null,"members":[]}`,
      );
      expect(result).toEqual({ ok: false, problem: { kind: 'unknown-broker', broker: 'null' } });
    });
  }

  // A stored URL only where `--broker-url` would accept one: the cloud brokers'
  // values are a project id and a secret, and memory has no endpoint.
  for (const broker of ['memory', 'pubsub', 'service-bus']) {
    for (const version of [1, 2]) {
      it(`refuses a stored URL for ${broker} in a version-${version} manifest`, async () => {
        const fields =
          version === 1
            ? `"transport":"${broker}","transportUrl":"redis://x:1"`
            : `"broker":"${broker}","brokerUrl":"redis://x:1"`;
        const result = await read(`{"version":${version},"basePort":3000,${fields},"members":[]}`);
        expect(result).toMatchObject({ ok: false, problem: { kind: 'malformed' } });
      });
    }
  }

  // A version-2 file still carrying a version-1 field is half-migrated: which
  // field wins is a guess, so neither does.
  for (const field of ['"transport":"redis"', '"transportUrl":"redis://x"']) {
    it(`refuses a version-2 manifest that still carries ${field}`, async () => {
      const result = await read(
        `{"version":${WORKSPACE_VERSION},"basePort":3000,"broker":"redis",${field},"members":[]}`,
      );
      expect(result).toMatchObject({ ok: false, problem: { kind: 'malformed' } });
    });
  }

  // A recorded name outside the Compose/Docker grammar is named, not reported as an
  // unreadable file, and never re-slugged (that would move every built image).
  for (const name of ['Acme', 'my app', '-shop', 'shop_']) {
    it(`refuses a recorded name outside the grammar by name: ${name}`, async () => {
      const result = await read(
        `{"version":${WORKSPACE_VERSION},"name":${JSON.stringify(name)},"basePort":3000,"members":[]}`,
      );
      expect(result).toEqual({ ok: false, problem: { kind: 'invalid-name', name } });
      if (result.ok) return;
      const detail = manifestProblemDetail(result.problem);
      expect(detail).toContain('Fix `name` in the manifest.');
      expect(detail).toContain(`"${name}"`);
    });
  }

  it('still reads a name that is not a string as malformed', async () => {
    const result = await read(
      `{"version":${WORKSPACE_VERSION},"name":7,"basePort":3000,"members":[]}`,
    );
    expect(result).toMatchObject({ ok: false, problem: { kind: 'malformed' } });
  });

  describe('a member name', () => {
    for (const name of ['Orders_V2', 'a--b', '123', 'billing\u000ax']) {
      it(`refuses ${JSON.stringify(name)} by name, and the detail suggests a rename where one exists`, async () => {
        const result = await read(
          JSON.stringify({
            version: WORKSPACE_VERSION,
            basePort: 3000,
            members: [{ name, port: 3000 }],
          }),
        );
        expect(result).toEqual({ ok: false, problem: { kind: 'invalid-member-name', name } });
        if (result.ok) return;
        const detail = manifestProblemDetail(result.problem) ?? '';
        expect(detail).toContain(`Its member "${escapeName(name)}" is not a name`);
        expect(detail).not.toContain('\n');
        expect(detail.includes('for example to')).toBe(name !== '123');
      });
    }

    it.each(['orders-pods', 'a'.repeat(59)])(
      'refuses the Kubernetes Service collision or overlong name %j',
      async (name) => {
        expect(isMemberName(name)).toBe(false);
        const result = await read(
          JSON.stringify({
            version: WORKSPACE_VERSION,
            basePort: 3000,
            members: [{ name, port: 3000 }],
          }),
        );
        expect(result).toEqual({ ok: false, problem: { kind: 'invalid-member-name', name } });
        if (result.ok) return;
        const detail = manifestProblemDetail(result.problem) ?? '';
        expect(detail).toContain('-pods');
        expect(detail).toContain('58 characters');
      },
    );

    it('refuses a non-ASCII member name when the manifest is read', async () => {
      expect(isMemberName('café')).toBe(false);
      const result = await read(
        JSON.stringify({
          version: WORKSPACE_VERSION,
          basePort: 3000,
          members: [{ name: 'café', port: 3000 }],
        }),
      );
      expect(result).toEqual({ ok: false, problem: { kind: 'invalid-member-name', name: 'café' } });
    });

    it('accepts an innocent 58-character name whose pods Service is exactly 63 characters', async () => {
      const name = 'a'.repeat(58);
      expect(isMemberName(name)).toBe(true);
      expect(`${name}-pods`).toHaveLength(63);
      const result = await read(
        JSON.stringify({
          version: WORKSPACE_VERSION,
          basePort: 3000,
          members: [{ name, port: 3000 }],
        }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.members[0]?.name).toBe(name);
    });

    it('gives no detail for a problem the generic refusal explains', () => {
      expect(manifestProblemDetail({ kind: 'malformed' })).toBeUndefined();
    });
  });

  describe('a member rpc', () => {
    it('reads grpc, and normalizes a spelled-out http to absent', async () => {
      const result = await read(
        `{"version":${WORKSPACE_VERSION},"basePort":3000,"members":[` +
          `{"name":"a","port":3000,"rpc":"grpc"},{"name":"b","port":3001,"rpc":"http"},` +
          `{"name":"c","port":3002}]}`,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.members).toEqual([
        { name: 'a', port: 3000, rpc: 'grpc' },
        { name: 'b', port: 3001 },
        { name: 'c', port: 3002 },
      ]);
    });

    for (const value of ['"rest"', '1', 'null']) {
      it(`refuses rpc ${value} as malformed`, async () => {
        const result = await read(
          `{"version":${WORKSPACE_VERSION},"basePort":3000,"members":[{"name":"a","port":3000,"rpc":${value}}]}`,
        );
        expect(result).toMatchObject({ ok: false, problem: { kind: 'malformed' } });
      });
    }
  });

  // M138 §3.1: the version-1 `transport` maps onto a broker and per-member rpc.
  // Every row here is a row of the plan's table; the result always carries the
  // CURRENT version, so a re-serialized manifest never writes `version: 1` back.
  describe('a version-1 manifest', () => {
    const MEMBERS = '[{"name":"a","port":3000},{"name":"b","port":3001}]';
    for (const [label, fields, broker, url, grpc] of [
      ['a broker transport', '"transport":"rabbitmq",', 'rabbitmq', undefined, false],
      [
        'a broker transport and its URL',
        '"transport":"redis","transportUrl":"redis://shared:6379",',
        'redis',
        'redis://shared:6379',
        false,
      ],
      ['the grpc transport', '"transport":"grpc",', 'memory', undefined, true],
      ['the http transport', '"transport":"http",', 'memory', undefined, false],
      ['no transport', '', 'memory', undefined, false],
    ] as const) {
      it(`maps ${label}`, async () => {
        const result = await read(`{"version":1,"basePort":3000,${fields}"members":${MEMBERS}}`);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.manifest.version).toBe(WORKSPACE_VERSION);
        expect(result.manifest.broker).toBe(broker);
        expect(result.manifest.brokerUrl).toBe(url);
        expect(result.manifest.members.map((member) => member.rpc)).toEqual(
          grpc ? ['grpc', 'grpc'] : [undefined, undefined],
        );
      });
    }

    for (const transport of ['http', 'grpc']) {
      it(`refuses a transportUrl beside the ${transport} transport`, async () => {
        const result = await read(
          `{"version":1,"basePort":3000,"transport":"${transport}","transportUrl":"redis://x","members":[]}`,
        );
        expect(result).toMatchObject({ ok: false, problem: { kind: 'malformed' } });
      });
    }

    for (const [label, value] of [
      ['an unknown name', '"carrier-pigeon"'],
      ['a number', '42'],
    ] as const) {
      it(`refuses ${label} as the transport, as an unknown broker`, async () => {
        const result = await read(
          `{"version":1,"basePort":3000,"transport":${value},"members":[]}`,
        );
        expect(result).toEqual({
          ok: false,
          problem: { kind: 'unknown-broker', broker: String(JSON.parse(value)) },
        });
      });
    }

    for (const field of ['"broker":"redis"', '"brokerUrl":"redis://x"', '"transportUrl":42']) {
      it(`refuses a version-1 manifest carrying ${field}`, async () => {
        const result = await read(`{"version":1,"basePort":3000,${field},"members":[]}`);
        expect(result).toMatchObject({ ok: false, problem: { kind: 'malformed' } });
      });
    }

    it('writes back as version 2 with the mapped fields', async () => {
      const result = await read(
        `{"version":1,"basePort":3000,"transport":"grpc","members":[{"name":"a","port":3000}]}`,
      );
      if (!result.ok) throw new Error('expected a manifest');
      const again = await read(renderWorkspaceManifest(result.manifest));
      expect(again).toEqual(result);
      expect(JSON.parse(renderWorkspaceManifest(result.manifest))).toMatchObject({
        version: 2,
        broker: 'memory',
        members: [{ name: 'a', port: 3000, rpc: 'grpc' }],
      });
    });
  });

  it('refuses version 3', async () => {
    const result = await read('{"version":3,"basePort":3000,"members":[]}');
    expect(result).toEqual({ ok: false, problem: { kind: 'unsupported-version', version: 3 } });
  });

  it('reports a missing basePort', async () => {
    const result = await readWorkspaceManifest(
      workspace(`{"version":${WORKSPACE_VERSION},"members":[]}`),
      '/ws',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  it('reports members that are not an array', async () => {
    const result = await readWorkspaceManifest(
      workspace(`{"version":${WORKSPACE_VERSION},"basePort":3000,"members":{}}`),
      '/ws',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  // One bad entry invalidates the manifest rather than being dropped: a
  // silently omitted member is one every sibling's map stops naming, and the
  // CLI would then hand its port to someone else.
  for (const [label, entry] of [
    ['a non-object entry', '"orders"'],
    ['a null entry', 'null'],
    ['an entry with no name', '{"port":3000}'],
    ['an entry with an empty name', '{"name":"","port":3000}'],
    ['an entry with no port', '{"name":"orders"}'],
    ['an entry whose port is not a number', '{"name":"orders","port":"3000"}'],
  ] as const) {
    it(`reports ${label}`, async () => {
      const result = await readWorkspaceManifest(
        workspace(`{"version":${WORKSPACE_VERSION},"basePort":3000,"members":[${entry}]}`),
        '/ws',
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problem.kind).toBe('malformed');
    });
  }

  // A port outside the bindable range is checked on the way IN, because every
  // one of them is written into a member's own entry point AND into every
  // sibling's discovery map. Verified against the real kernel: `app.start()`
  // throws `Invalid port (out of range)` for 99999 and -1, while 0 BINDS on an
  // arbitrary free port — so the member starts, looks healthy, and every sibling
  // dialling 0 is refused. All three must be refused here, not propagated.
  for (const port of [99999, 0, -1, 65536, 30.5]) {
    it(`refuses a member port of ${port}, naming the value and the member`, async () => {
      const result = await readWorkspaceManifest(
        workspace(
          `{"version":${WORKSPACE_VERSION},"basePort":3000,` +
            `"members":[{"name":"orders","port":${port}}]}`,
        ),
        '/ws',
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problem.kind).toBe('invalid-port');
      if (result.problem.kind !== 'invalid-port') return;
      expect(result.problem.port).toBe(port);
      expect(result.problem.field).toContain('orders');
    });
  }

  it('refuses an out-of-range basePort, naming the field', async () => {
    const result = await readWorkspaceManifest(
      workspace(`{"version":${WORKSPACE_VERSION},"basePort":99999,"members":[]}`),
      '/ws',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('invalid-port');
    if (result.problem.kind !== 'invalid-port') return;
    expect(result.problem.field).toBe('basePort');
  });

  it('reports a basePort that is not a number as malformed, not as a bad port', async () => {
    const result = await readWorkspaceManifest(
      workspace(`{"version":${WORKSPACE_VERSION},"basePort":"3000","members":[]}`),
      '/ws',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });

  it('accepts the range boundaries', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        `{"version":${WORKSPACE_VERSION},"basePort":1,` +
          `"members":[{"name":"a","port":1},{"name":"b","port":65535}]}`,
      ),
      '/ws',
    );
    expect(result.ok).toBe(true);
  });

  // A manifest made by 0.13.0 has no name. The reader derives it from the dir
  // it already has, so every command sees a name without the file gaining one
  // until the next write.
  it('reads a manifest without name as the root basename’s slug', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        `{"version":${WORKSPACE_VERSION},"runtime":"deno","basePort":3000,"broker":"memory","members":[]}`,
      ),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.name).toBe('ws');
  });

  it('slugs the basename when the root directory needs one', async () => {
    const fs = createFakeFs({
      [`/work/My App/${WORKSPACE_MANIFEST}`]: `{"version":${WORKSPACE_VERSION},"runtime":"deno","basePort":3000,"broker":"memory","members":[]}`,
    });
    const result = await readWorkspaceManifest(fs, '/work/My App');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.name).toBe('myapp');
  });

  it('keeps a recorded name, which a renamed directory would otherwise change', async () => {
    const fs = createFakeFs({
      [`/work/renamed/${WORKSPACE_MANIFEST}`]: JSON.stringify({
        version: WORKSPACE_VERSION,
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        name: 'original',
        members: [],
      }),
    });
    const result = await readWorkspaceManifest(fs, '/work/renamed');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.name).toBe('original');
  });

  it('refuses a recorded name outside Compose’s project-name grammar', async () => {
    const fs = workspace(
      `{"version":${WORKSPACE_VERSION},"runtime":"deno","basePort":3000,"broker":"memory","name":"My App","members":[]}`,
    );
    const result = await readWorkspaceManifest(fs, '/ws');
    expect(result).toEqual({ ok: false, problem: { kind: 'invalid-name', name: 'My App' } });
  });

  it.each(['shop_', 'a_-b', 'a___b'])(
    'refuses a recorded name outside the combined Compose and Docker grammar: %s',
    async (name) => {
      const result = await readWorkspaceManifest(
        workspace(
          JSON.stringify({
            version: WORKSPACE_VERSION,
            runtime: 'deno',
            basePort: 3000,
            broker: 'memory',
            name,
            members: [],
          }),
        ),
        '/ws',
      );
      expect(result).toEqual({ ok: false, problem: { kind: 'invalid-name', name } });
    },
  );

  it('accepts a recorded name with Docker’s valid double-underscore separator', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        JSON.stringify({
          version: WORKSPACE_VERSION,
          runtime: 'deno',
          basePort: 3000,
          broker: 'memory',
          name: 'a__b',
          members: [],
        }),
      ),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.name).toBe('a__b');
  });

  it('refuses a recorded name that is not a string', async () => {
    const fs = workspace(
      `{"version":${WORKSPACE_VERSION},"runtime":"deno","basePort":3000,"broker":"memory","name":42,"members":[]}`,
    );
    const result = await readWorkspaceManifest(fs, '/ws');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problem.kind).toBe('malformed');
  });
});

describe('deploy settings', () => {
  function withDeploy(deploy: unknown, index = 0) {
    return JSON.stringify({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: Array.from({ length: index + 1 }, (_, i) => ({
        name: ['orders', 'billing'][i],
        port: 3000 + i,
        // Probe paths and the healthcheck apply only to an HTTP-probed member.
        ...(i === index ? { healthProbes: true, deploy } : {}),
      })),
    });
  }

  it('keeps WorkspaceDeploySettings closed to unknown keys', () => {
    expectTypeOf<WorkspaceDeploySettings>().not.toHaveProperty('replias');
  });

  it('round-trips a deploy block through the renderer', async () => {
    const manifest: WorkspaceManifest = {
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [
        {
          name: 'orders',
          port: 3000,
          healthProbes: true,
          deploy: {
            replicas: 2,
            resources: { cpuRequest: '500m', memoryRequest: '256Mi', memoryLimit: '1Gi' },
            readiness: { path: '/ready-check', initialDelaySeconds: 3, periodSeconds: 7 },
            liveness: { path: '/live-check', initialDelaySeconds: 12, periodSeconds: 14 },
            healthcheck: { interval: '10s', timeout: '4s', retries: 20, startPeriod: '45s' },
          },
        },
      ],
    };
    const result = await readWorkspaceManifest(workspace(renderWorkspaceManifest(manifest)), '/ws');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([]);
    expect(result.manifest.members).toEqual(manifest.members);
  });

  it('reads a member with no deploy block, and says nothing about it', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        `{"version":${WORKSPACE_VERSION},"basePort":3000,"members":[{"name":"orders","port":3000}]}`,
      ),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.members).toEqual([{ name: 'orders', port: 3000 }]);
    expect(result.warnings).toEqual([]);
  });

  it('refuses an explicit null deploy rather than reading it as absent', async () => {
    // The same rule a recorded broker follows: only an ABSENT field takes the
    // default, an explicit null is a value this CLI does not know.
    const result = await readWorkspaceManifest(
      workspace(
        `{"version":${WORKSPACE_VERSION},"basePort":3000,"members":[{"name":"orders","port":3000,"deploy":null}]}`,
      ),
      '/ws',
    );
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: 'members[0].deploy',
        requirement: 'must be an object',
      },
    });
  });

  it('refuses an invalid replicas with the field path and the requirement', async () => {
    for (const replicas of [
      0,
      -1,
      1.5,
      '2',
      null,
      1e21,
      2_147_483_648,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const result = await readWorkspaceManifest(workspace(withDeploy({ replicas }, 1)), '/ws');
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[1].deploy.replicas',
          requirement: 'must be an integer from 1 through 2147483647',
        },
      });
    }
  });

  it('reads the .dockerignore rules a member adds', async () => {
    const dockerignore = ['secrets/', 'data/**', 'notes..txt', 'a b'];
    const result = await readWorkspaceManifest(workspace(withDeploy({ dockerignore })), '/ws');
    expect(result.ok && result.manifest.members[0]?.deploy).toEqual({ dockerignore });
  });

  it('refuses a .dockerignore rule that would reach outside the member', async () => {
    for (const [line, problem] of [
      ['!dist', 'keeps a file another rule leaves out'],
      ['../other/.env', 'leaves the folder it is written for'],
      ['a/../../b', 'leaves the folder it is written for'],
      ['/secrets', 'is an absolute path'],
      ['.', 'names the whole folder'],
      ['././', 'names the whole folder'],
      ['# note', 'is a comment'],
      ['x'.repeat(4097), 'is longer than 4096 characters'],
      ['', 'is empty or has spaces around it'],
      [' !dist', 'is empty or has spaces around it'],
      ['a\n!**/.env', 'holds a control character'],
      [7, 'is not a string'],
    ] as const) {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ dockerignore: ['ok', line] })),
        '/ws',
      );
      expect(result, JSON.stringify(line)).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy.dockerignore[1]',
          requirement: `must be a path or pattern inside the member; it ${problem}`,
        },
      });
    }
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ dockerignore: 'secrets/' })),
      '/ws',
    );
    expect(result).toMatchObject({
      ok: false,
      problem: { requirement: 'must be a list of rules' },
    });
  });

  it('reads the rules for libs/, and refuses one that would reach outside it', async () => {
    const read = (libsDockerignore: unknown) =>
      readWorkspaceManifest(
        workspace(JSON.stringify({ ...JSON.parse(withDeploy({})), libsDockerignore })),
        '/ws',
      );
    const kept = await read(['secret.key', '**/*.key']);
    expect(kept.ok && kept.manifest.libsDockerignore).toEqual(['secret.key', '**/*.key']);
    expect(kept.ok && JSON.parse(renderWorkspaceManifest(kept.manifest)).libsDockerignore).toEqual([
      'secret.key',
      '**/*.key',
    ]);
    const absent = await read(undefined);
    expect(absent.ok && 'libsDockerignore' in absent.manifest).toBe(false);
    expect(await read(['ok', '../apps/shop/src'])).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: 'libsDockerignore[1]',
        requirement:
          'must be a path or pattern inside libs/; it leaves the folder it is written for',
      },
    });
    expect(await read('secret.key')).toMatchObject({
      problem: { field: 'libsDockerignore', requirement: 'must be a list of rules' },
    });
  });

  it('accepts the int32 replicas boundaries', async () => {
    for (const replicas of [1, 2_147_483_647]) {
      const result = await readWorkspaceManifest(workspace(withDeploy({ replicas })), '/ws');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.members[0]?.deploy?.replicas).toBe(replicas);
    }
  });

  it('refuses a resources quantity that is not a quantity', async () => {
    for (const cpuRequest of [
      'fast',
      '50abcd',
      '1MI',
      '50m ',
      '1.2.3',
      // Outside the accepted subset: an exponent, an n or u suffix, a leading point,
      // more than three decimals, or more than 19 digits.
      '1e3',
      '0e9223372036854775808',
      '1E-3',
      '1n',
      '1000u',
      '.5',
      '1.0005',
      '12345678901234567890',
      // In the subset, but past int64 in the base unit or finer than 1m. A point
      // needs a digit on both sides.
      '5.',
      '8Ei',
      '8192Pi',
      '9223372036854775808',
      '0.5m',
      '0.001m',
    ]) {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ resources: { cpuRequest } })),
        '/ws',
      );
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy.resources.cpuRequest',
          requirement:
            'must be a quantity such as "50m" or "128Mi": one to 19 digits, optionally a point and one to three decimals, then an optional suffix (Ki to Ei, m, k, M, G, T, P, E), no exponent; zero, or a whole number of thousandths, at most 2^63-1 cores',
        },
      });
    }
  });

  it('accepts unsigned and fractional quantities with a suffix', async () => {
    for (const cpuRequest of [
      '0',
      '0.5',
      '1000',
      '0.001',
      '1.5Gi',
      '128Mi',
      '50m',
      '1.5k',
      '7Ei',
      '9223372036854775807',
    ]) {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ resources: { cpuRequest } })),
        '/ws',
      );
      expect(result.ok, cpuRequest).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.members[0]?.deploy?.resources?.cpuRequest).toBe(cpuRequest);
    }
  });

  it.each([
    // The refusal names the field the developer wrote, and says when the other side is a default.
    [
      { resources: { memoryRequest: '1Gi' } },
      0,
      'memoryRequest',
      'must not exceed memoryLimit (512Mi, the default)',
    ],
    [
      { resources: { memoryRequest: '1G', memoryLimit: '512Mi' } },
      1,
      'memoryRequest',
      'must not exceed memoryLimit (512Mi)',
    ],
    [
      { resources: { memoryRequest: '128Mi', memoryLimit: '100Mi' } },
      0,
      'memoryRequest',
      'must not exceed memoryLimit (100Mi)',
    ],
    [
      { resources: { memoryLimit: '64Mi' } },
      0,
      'memoryLimit',
      'must be at least the memory request (128Mi, the default)',
    ],
  ] as const)(
    'refuses a memory request above the rendered limit: %j',
    async (deploy, index, field, requirement) => {
      const result = await readWorkspaceManifest(workspace(withDeploy(deploy, index)), '/ws');
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: `members[${index}].deploy.resources.${field}`,
          requirement,
        },
      });
    },
  );

  it.each([
    ['memoryRequest', '256m'],
    ['memoryRequest', '0.5'],
    ['memoryRequest', '1.5'],
    ['memoryRequest', '999m'],
    ['memoryLimit', '512m'],
  ] as const)('refuses a fractional byte count for memory: %s %s', async (field, value) => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ resources: { [field]: value } })),
      '/ws',
    );
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: `members[0].deploy.resources.${field}`,
        requirement:
          'must be a quantity such as "50m" or "128Mi": one to 19 digits, optionally a point and one to three decimals, then an optional suffix (Ki to Ei, m, k, M, G, T, P, E), no exponent; a whole number of bytes up to 2^63-1',
      },
    });
  });

  it('accepts a zero memory request and limit', async () => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ resources: { memoryRequest: '0', memoryLimit: '0' } })),
      '/ws',
    );
    expect(result.ok).toBe(true);
  });

  it.each([
    ['1Ki', '1024'],
    ['1Mi', '1024Ki'],
    ['1Gi', '1024Mi'],
    ['1Ti', '1024Gi'],
    ['1Pi', '1024Ti'],
    ['1Ei', '1024Pi'],
    ['1k', '1000'],
    ['1M', '1000k'],
    ['1G', '1000M'],
    ['1T', '1000G'],
    ['1P', '1000T'],
    ['1E', '1000P'],
    ['0.001k', '1'],
    ['1000m', '1'],
    ['128Mi', '512Mi'],
  ] as const)(
    'accepts memory request %s at or below limit %s',
    async (memoryRequest, memoryLimit) => {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ resources: { memoryRequest, memoryLimit } })),
        '/ws',
      );
      expect(result.ok, `${memoryRequest} <= ${memoryLimit}`).toBe(true);
      if (!result.ok) return;
      expect(result.manifest.members[0]?.deploy?.resources).toEqual({ memoryRequest, memoryLimit });
    },
  );

  it.each([
    ['900Mi', '1Gi'],
    ['1000M', '1Gi'],
    ['1G', '1Gi'],
    ['127Mi', '128Mi'],
  ] as const)('accepts memory request %s below limit %s', async (memoryRequest, memoryLimit) => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ resources: { memoryRequest, memoryLimit } })),
      '/ws',
    );
    expect(result.ok).toBe(true);
  });

  it.each(['-500m', '-1', '+500m', '+1'])(
    'refuses a resource quantity with a sign: %s',
    async (cpuRequest) => {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ resources: { cpuRequest } })),
        '/ws',
      );
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy.resources.cpuRequest',
          requirement:
            'must be a quantity such as "50m" or "128Mi": one to 19 digits, optionally a point and one to three decimals, then an optional suffix (Ki to Ei, m, k, M, G, T, P, E), no exponent; zero, or a whole number of thousandths, at most 2^63-1 cores',
        },
      });
    },
  );

  it('refuses a readiness path with no leading slash', async () => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ readiness: { path: 'ready' } })),
      '/ws',
    );
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: 'members[0].deploy.readiness.path',
        requirement: 'must be a path such as "/ready"',
      },
    });
  });

  it.each([
    [
      { liveness: { periodSeconds: 10.5 } },
      'liveness.periodSeconds',
      'must be an integer from 1 through 2147483647',
    ],
    [
      { readiness: { periodSeconds: 0 } },
      'readiness.periodSeconds',
      'must be an integer from 1 through 2147483647',
    ],
    [
      { readiness: { initialDelaySeconds: -1 } },
      'readiness.initialDelaySeconds',
      'must be an integer from 0 through 2147483647',
    ],
  ] as const)('refuses an invalid probe delay or period: %j', async (probe, field, requirement) => {
    const result = await readWorkspaceManifest(workspace(withDeploy(probe)), '/ws');
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: `members[0].deploy.${field}`,
        requirement,
      },
    });
  });

  it.each([
    [
      { readiness: { initialDelaySeconds: 1e21 } },
      'readiness.initialDelaySeconds',
      'must be an integer from 0 through 2147483647',
    ],
    [
      { readiness: { periodSeconds: 1e21 } },
      'readiness.periodSeconds',
      'must be an integer from 1 through 2147483647',
    ],
    [
      { liveness: { initialDelaySeconds: 2_147_483_648 } },
      'liveness.initialDelaySeconds',
      'must be an integer from 0 through 2147483647',
    ],
    [
      { liveness: { periodSeconds: 3_000_000_000 } },
      'liveness.periodSeconds',
      'must be an integer from 1 through 2147483647',
    ],
    [
      { healthcheck: { retries: 1e21 } },
      'healthcheck.retries',
      'must be an integer from 1 through 2147483647',
    ],
    [
      { healthcheck: { retries: 2_147_483_648 } },
      'healthcheck.retries',
      'must be an integer from 1 through 2147483647',
    ],
  ] as const)(
    'refuses a probe or retry integer outside int32: %j',
    async (deploy, field, requirement) => {
      const result = await readWorkspaceManifest(workspace(withDeploy(deploy)), '/ws');
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: `members[0].deploy.${field}`,
          requirement,
        },
      });
    },
  );

  it('accepts the int32 boundaries for probe delays, periods and retries', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        withDeploy({
          readiness: { initialDelaySeconds: 0, periodSeconds: 2_147_483_647 },
          liveness: { initialDelaySeconds: 2_147_483_647, periodSeconds: 1 },
          healthcheck: { retries: 2_147_483_647 },
        }),
      ),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.members[0]?.deploy).toMatchObject({
      readiness: { initialDelaySeconds: 0, periodSeconds: 2_147_483_647 },
      liveness: { initialDelaySeconds: 2_147_483_647, periodSeconds: 1 },
      healthcheck: { retries: 2_147_483_647 },
    });
  });

  it.each(['3000000h', '9223372037s', '153722868m'])(
    'refuses a healthcheck duration past int64 nanoseconds: %s',
    async (interval) => {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ healthcheck: { interval } })),
        '/ws',
      );
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy.healthcheck.interval',
          requirement: 'must be a duration such as "5s"',
        },
      });
    },
  );

  it.each(['2562047h', '9223372036s', '5s', '30ms'])(
    'accepts a healthcheck duration within int64 nanoseconds: %s',
    async (startPeriod) => {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ healthcheck: { startPeriod } })),
        '/ws',
      );
      expect(result.ok).toBe(true);
    },
  );

  it.each(['3', 3, '', '3 s', '-1s', '9223372037s'])(
    'refuses a healthcheck timeout that is not a duration: %j',
    async (timeout) => {
      expect(
        await readWorkspaceManifest(workspace(withDeploy({ healthcheck: { timeout } })), '/ws'),
      ).toMatchObject({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy.healthcheck.timeout',
          requirement: 'must be a duration such as "5s"',
        },
      });
    },
  );

  it('refuses a healthcheck interval that is not a duration', async () => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ healthcheck: { interval: '5' } })),
      '/ws',
    );
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: 'members[0].deploy.healthcheck.interval',
        requirement: 'must be a duration such as "5s"',
      },
    });
  });

  it.each([0, 1.5])(
    'refuses healthcheck retries below one or not an integer: %s',
    async (retries) => {
      const result = await readWorkspaceManifest(
        workspace(withDeploy({ healthcheck: { retries } })),
        '/ws',
      );
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy.healthcheck.retries',
          requirement: 'must be an integer from 1 through 2147483647',
        },
      });
    },
  );

  it('refuses a deploy block that is not an object', async () => {
    for (const deploy of ['yes', 42, [], true]) {
      const result = await readWorkspaceManifest(workspace(withDeploy(deploy)), '/ws');
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: 'members[0].deploy',
          requirement: 'must be an object',
        },
      });
    }
  });

  it('refuses a nested block that is not an object', async () => {
    for (const [nested, label] of [
      [{ resources: '50m' }, 'resources'],
      [{ readiness: null }, 'readiness'],
      [{ healthcheck: [] }, 'healthcheck'],
    ] as const) {
      const result = await readWorkspaceManifest(workspace(withDeploy(nested)), '/ws');
      expect(result).toEqual({
        ok: false,
        problem: {
          kind: 'invalid-deploy-setting',
          field: `members[0].deploy.${label}`,
          requirement: 'must be an object',
        },
      });
    }
  });

  it('reports the detail as "<field> <requirement>"', () => {
    expect(
      manifestProblemDetail({
        kind: 'invalid-deploy-setting',
        field: 'members[1].deploy.replicas',
        requirement: 'must be an integer from 1 through 2147483647',
      }),
    ).toBe('members[1].deploy.replicas must be an integer from 1 through 2147483647');
  });

  it('warns that probe paths and a healthcheck are ignored without healthProbes, and not with it', async () => {
    const settings = {
      readiness: { path: '/healthz' },
      liveness: { path: '/livez' },
      healthcheck: { interval: '5s' },
    };
    const unprobed = JSON.parse(withDeploy(settings)) as { members: Record<string, unknown>[] };
    delete unprobed.members[0]!['healthProbes'];
    const tcp = await readWorkspaceManifest(workspace(JSON.stringify(unprobed)), '/ws');
    expect(tcp.ok).toBe(true);
    if (!tcp.ok) return;
    expect(tcp.warnings).toEqual(
      ['readiness.path', 'liveness.path', 'healthcheck'].map(
        (field) =>
          `member "orders" sets deploy.${field}, which applies only to HTTP health probes; without healthProbes: true it renders TCP probes and no Compose healthcheck, so the setting is ignored`,
      ),
    );
    const http = await readWorkspaceManifest(workspace(withDeploy(settings)), '/ws');
    expect(http.ok).toBe(true);
    if (!http.ok) return;
    expect(http.warnings).toEqual([]);
  });

  it('warns about an unknown top-level deploy key, once', async () => {
    const result = await readWorkspaceManifest(workspace(withDeploy({ replias: 2 })), '/ws');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([
      'member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    ]);
  });

  it('warns about unknown nested keys by their dotted path', async () => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ resources: { cpus: '50m', memoryLimit: '1Gi' } })),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([
      'member "orders" has unknown deploy key "resources.cpus"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    ]);
    expect(result.manifest.members[0]?.deploy?.resources).toEqual({
      cpus: '50m',
      memoryLimit: '1Gi',
    });
  });

  it('keeps unknown deploy keys at the top level and inside every nested block', async () => {
    const deploy = {
      replias: 3,
      replicas: 2,
      resources: { memroyLimit: '1Gi', memoryLimit: '2Gi' },
      readiness: { path: '/ready', patth: '/typo' },
      liveness: { initialDelaySeconds: 2, initialDelaySecond: 3 },
      healthcheck: { interval: '5s', intervall: '10s' },
    };
    const result = await readWorkspaceManifest(workspace(withDeploy(deploy)), '/ws');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([
      'member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "orders" has unknown deploy key "resources.memroyLimit"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "orders" has unknown deploy key "readiness.patth"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "orders" has unknown deploy key "liveness.initialDelaySecond"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "orders" has unknown deploy key "healthcheck.intervall"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    ]);
    const rendered = renderWorkspaceManifest(result.manifest);
    expect(JSON.parse(rendered).members[0].deploy).toEqual(deploy);
  });

  it('writes unknown keys back unchanged and warns about them again on the next read', async () => {
    const deploy = { replias: 3, resources: { memroyLimit: '1Gi' } };
    const warnings = [
      'member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "orders" has unknown deploy key "resources.memroyLimit"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    ];
    const first = await readWorkspaceManifest(workspace(withDeploy(deploy)), '/ws');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.warnings).toEqual(warnings);

    const rendered = renderWorkspaceManifest(first.manifest);
    expect(JSON.parse(rendered).members[0].deploy).toEqual(deploy);
    const second = await readWorkspaceManifest(workspace(rendered), '/ws');
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.warnings).toEqual(warnings);
  });

  it('still refuses a bad known value next to an unknown deploy key', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        withDeploy({
          replias: 3,
          resources: { memroyLimit: '1Gi', memoryLimit: 'not-a-quantity' },
        }),
      ),
      '/ws',
    );
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: 'members[0].deploy.resources.memoryLimit',
        requirement:
          'must be a quantity such as "50m" or "128Mi": one to 19 digits, optionally a point and one to three decimals, then an optional suffix (Ki to Ei, m, k, M, G, T, P, E), no exponent; a whole number of bytes up to 2^63-1',
      },
    });
  });

  it('warns once per unknown key, across members, in manifest order', async () => {
    const result = await readWorkspaceManifest(
      workspace(
        JSON.stringify({
          version: WORKSPACE_VERSION,
          name: 'ws',
          runtime: 'deno',
          basePort: 3000,
          members: [
            { name: 'orders', port: 3000, deploy: { replicas: 2, wat: 1, wobble: 2 } },
            {
              name: 'billing',
              port: 3001,
              healthProbes: true,
              deploy: { liveness: { path: '/up', wat: 1 } },
            },
          ],
        }),
      ),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([
      'member "orders" has unknown deploy key "wat"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "orders" has unknown deploy key "wobble"; it is ignored and kept in setu.workspace.json until you fix or remove it',
      'member "billing" has unknown deploy key "liveness.wat"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    ]);
  });

  it('keeps a bad member’s warning out when the same read refuses', async () => {
    // The whole read refuses on the bad member: a warning for a workspace that
    // cannot be used at all would be noise.
    const result = await readWorkspaceManifest(
      workspace(
        JSON.stringify({
          version: WORKSPACE_VERSION,
          basePort: 3000,
          members: [
            { name: 'orders', port: 3000, deploy: { replias: 2 } },
            { name: 'billing', port: 3001, deploy: { replicas: 0 } },
          ],
        }),
      ),
      '/ws',
    );
    expect(result).toEqual({
      ok: false,
      problem: {
        kind: 'invalid-deploy-setting',
        field: 'members[1].deploy.replicas',
        requirement: 'must be an integer from 1 through 2147483647',
      },
    });
  });

  it('warns for a key, not for a value, and never for a valid key', async () => {
    const result = await readWorkspaceManifest(
      workspace(withDeploy({ readiness: { path: '/ready', initialDelaySeconds: 0 } })),
      '/ws',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([]);
    expect(result.manifest.members[0]?.deploy?.readiness).toEqual({
      path: '/ready',
      initialDelaySeconds: 0,
    });
  });
});

describe('workspaceProjectSlugOf', () => {
  // Every command that names a project from its root goes through this one
  // function, so a trailing slash cannot turn the basename into ''.
  it('slugs the last path segment, ignoring trailing slashes', () => {
    expect(workspaceProjectSlugOf('/work/My Shop')).toBe('myshop');
    expect(workspaceProjectSlugOf('/work/shop-a/')).toBe('shop-a');
    expect(workspaceProjectSlugOf('/work/shop-a///')).toBe('shop-a');
  });

  it('falls back to setu-workspace for the filesystem root', () => {
    expect(workspaceProjectSlugOf('/')).toBe('setu-workspace');
  });
});

describe('workspaceProjectSlug', () => {
  // The grammar is Compose’s project-name grammar, lower-cased: the first
  // character alphanumeric, then alphanumerics, underscores and hyphens.
  it('lower-cases the basename and keeps the grammar’s characters', () => {
    expect(workspaceProjectSlug('my-app_2')).toBe('my-app_2');
    expect(workspaceProjectSlug('My-App_2')).toBe('my-app_2');
    expect(workspaceProjectSlug('MYAPP')).toBe('myapp');
  });

  it('collapses separator runs Docker forbids and drops trailing separators', () => {
    expect(workspaceProjectSlug('shop_')).toBe('shop');
    expect(workspaceProjectSlug('a_-b')).toBe('a-b');
    expect(workspaceProjectSlug('a___b')).toBe('a-b');
    expect(workspaceProjectSlug('a__b')).toBe('a__b');
  });

  it('drops a space rather than keeping one the grammar excludes', () => {
    expect(workspaceProjectSlug('My App')).toBe('myapp');
  });

  it('never starts with punctuation, even when the basename does', () => {
    expect(workspaceProjectSlug('-my-app')).toBe('my-app');
    expect(workspaceProjectSlug('.hidden')).toBe('hidden');
    expect(workspaceProjectSlug('._-x')).toBe('x');
  });

  it('is setu-workspace only when nothing of the grammar remains', () => {
    expect(workspaceProjectSlug('')).toBe('setu-workspace');
    expect(workspaceProjectSlug('...')).toBe('setu-workspace');
    expect(workspaceProjectSlug('-_ ')).toBe('setu-workspace');
  });
});

describe('isUsablePort', () => {
  it('accepts the whole bindable range and nothing outside it', () => {
    for (const usable of [MIN_PORT, 3000, MAX_PORT]) {
      expect(isUsablePort(usable)).toBe(true);
    }
    // 0 binds an arbitrary free port rather than failing, which is why it is
    // excluded here rather than left to `app.start()` to reject.
    for (const unusable of [0, -1, MAX_PORT + 1, 30.5, Number.NaN, '3000', null, undefined]) {
      expect(isUsablePort(unusable)).toBe(false);
    }
  });
});

describe('renderWorkspaceManifest', () => {
  it('round-trips through the reader', async () => {
    const manifest: WorkspaceManifest = {
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 4100,
      broker: 'memory',
      members: [
        { name: 'orders', port: 4100 },
        { name: 'billing', port: 4101 },
      ],
    };
    const result = await readWorkspaceManifest(workspace(renderWorkspaceManifest(manifest)), '/ws');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toEqual(manifest);
  });

  it('renders a known-only deploy block byte-for-byte in the existing field order', () => {
    const rendered = renderWorkspaceManifest({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [
        {
          name: 'orders',
          port: 3000,
          deploy: {
            replicas: 2,
            resources: { cpuRequest: '500m', memoryRequest: '256Mi', memoryLimit: '1Gi' },
            readiness: { path: '/ready', initialDelaySeconds: 3, periodSeconds: 7 },
            liveness: { path: '/live', initialDelaySeconds: 12, periodSeconds: 14 },
            healthcheck: { interval: '10s', timeout: '4s', retries: 20, startPeriod: '45s' },
          },
        },
      ],
    });
    expect(rendered).toBe(`{
  "version": 2,
  "name": "ws",
  "cliVersion": "${VERSION}",
  "runtime": "deno",
  "basePort": 3000,
  "broker": "memory",
  "members": [
    {
      "name": "orders",
      "port": 3000,
      "deploy": {
        "replicas": 2,
        "resources": {
          "cpuRequest": "500m",
          "memoryRequest": "256Mi",
          "memoryLimit": "1Gi"
        },
        "readiness": {
          "path": "/ready",
          "initialDelaySeconds": 3,
          "periodSeconds": 7
        },
        "liveness": {
          "path": "/live",
          "initialDelaySeconds": 12,
          "periodSeconds": 14
        },
        "healthcheck": {
          "interval": "10s",
          "timeout": "4s",
          "retries": 20,
          "startPeriod": "45s"
        }
      }
    }
  ]
}
`);
  });

  it('ends in a newline, so the file is not truncated on the last line', () => {
    const rendered = renderWorkspaceManifest({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [],
    });
    expect(rendered.endsWith('\n')).toBe(true);
  });

  it('records name, right after version, in the file every command re-reads', () => {
    const rendered = renderWorkspaceManifest({
      version: WORKSPACE_VERSION,
      name: 'acme',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [],
    });
    const keys = Object.keys(JSON.parse(rendered));
    expect(keys.slice(0, 2)).toEqual(['version', 'name']);
    expect(JSON.parse(rendered).name).toBe('acme');
  });
});

describe('allocatePort', () => {
  it('gives the first member the base port', () => {
    expect(
      allocatePort({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [],
      }),
    ).toBe(3000);
  });

  it('gives the next member one above the highest in use', () => {
    expect(
      allocatePort({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [
          { name: 'a', port: 3000 },
          { name: 'b', port: 3001 },
        ],
      }),
    ).toBe(3002);
  });

  // Derived from the MAXIMUM, not the count: a member hand-edited to a higher
  // port must not have that port handed to someone else.
  it('respects a member hand-edited above the base', () => {
    expect(
      allocatePort({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [
          { name: 'a', port: 4100 },
          { name: 'b', port: 3001 },
        ],
      }),
    ).toBe(4101);
  });

  // Member order comes from a file a human may reorder.
  it('does not depend on member order', () => {
    const ports = [
      { name: 'a', port: 3005 },
      { name: 'b', port: 3001 },
    ];
    const forwards = allocatePort({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: ports,
    });
    const backwards = allocatePort({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [...ports].reverse(),
    });
    expect(forwards).toBe(backwards);
    expect(forwards).toBe(3006);
  });

  // 65536 is not a port. Handing it out would write a `main.ts` that throws
  // `Invalid port (out of range)` the first time it runs.
  it('reports exhaustion rather than allocating past the range', () => {
    expect(
      allocatePort({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: MAX_PORT,
        broker: 'memory',
        members: [{ name: 'a', port: MAX_PORT }],
      }),
    ).toBeUndefined();
  });

  it('still allocates the last usable port', () => {
    expect(
      allocatePort({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: MAX_PORT - 1,
        broker: 'memory',
        members: [{ name: 'a', port: MAX_PORT - 1 }],
      }),
    ).toBe(MAX_PORT);
  });
});

describe('a manifest this CLI cannot use', () => {
  const base = { version: 2, name: 'ws', runtime: 'node', basePort: 3000, members: [] };
  const member = { name: 'a', port: 3000 };
  it.each([
    [[], 'It must hold a JSON object.'],
    [{ ...base, version: '2' }, '`version` must be a number.'],
    [{ ...base, name: 7 }, '`name` must be a string.'],
    [{ ...base, basePort: '3000' }, '`basePort` must be a number.'],
    [{ ...base, devBasePort: '1' }, '`devBasePort` must be a number.'],
    [{ ...base, devtoolBasePort: '1' }, '`devtoolBasePort` must be a number.'],
    [{ ...base, members: {} }, '`members` must be an array.'],
    [{ ...base, broker: 'redis', brokerUrl: 7 }, '`brokerUrl` must be a string.'],
    [{ ...base, brokerUrl: 'x' }, '`brokerUrl` cannot be set for the memory broker.'],
    [{ ...base, members: [member, 7] }, 'In `members[1]`, the entry must be an object.'],
    [{ ...base, members: [{ port: 1 }] }, 'In `members[0]`, `name` must be a member name.'],
    [{ ...base, members: [{ name: 'a', port: '1' }] }, 'In `members[0]`, `port` must be a number.'],
    [
      { ...base, members: [{ ...member, dependsOn: 'b' }] },
      'In `members[0]`, `dependsOn` must be an array of member names.',
    ],
    [
      { ...base, members: [{ ...member, dependsOn: ['b'] }] },
      '`members.a.dependsOn` must name other members, each once.',
    ],
    [
      { ...base, members: [{ ...member, rpc: 'x' }] },
      'In `members[0]`, `rpc` must be "http" or "grpc".',
    ],
  ])('says what is wrong in %j', async (value, detail) => {
    const read = await readWorkspaceManifest(workspace(JSON.stringify(value)), '/ws');
    expect(read).toEqual({ ok: false, problem: { kind: 'malformed', detail } });
    expect(manifestProblemDetail({ kind: 'malformed', detail })).toBe(detail);
  });

  it('says which newer version wrote it, and to upgrade', async () => {
    const read = await readWorkspaceManifest(
      workspace(JSON.stringify({ ...base, version: 3, cliVersion: '9.1.0' })),
      '/ws',
    );
    expect(read).toEqual({
      ok: false,
      problem: { kind: 'unsupported-version', version: 3, cliVersion: '9.1.0' },
    });
    expect(
      manifestProblemDetail({ kind: 'unsupported-version', version: 3, cliVersion: '9.1.0' }),
    ).toBe('A newer setu 9.1.0 wrote it (version 3). Upgrade the CLI, then run this again.');
    expect(manifestProblemDetail({ kind: 'unsupported-version', version: 3 })).toContain(
      'A newer setu wrote it',
    );
    expect(manifestProblemDetail({ kind: 'unsupported-version', version: 0 })).toBeUndefined();
  });
});
