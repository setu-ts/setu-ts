import { importSource } from '../../../../../test/node-helpers.ts';
import { describe, expect, it } from 'vitest';
import {
  DISCOVERY_MODULE,
  DISCOVERY_OPTIONS_EXPORT,
  DISCOVERY_SPECIFIER,
  renderDiscoveryModule,
  SERVICE_ENDPOINTS_EXPORT,
  SERVICE_PORT_EXPORT,
} from '../../../src/workspace/discovery-module.ts';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';
import type { WorkspaceMember } from '../../../src/workspace/manifest.ts';

const ORDERS: WorkspaceMember = { name: 'orders', port: 3000 };
const BILLING: WorkspaceMember = { name: 'billing', port: 3001 };
const SHIPPING: WorkspaceMember = { name: 'shipping', port: 3002 };

it('X87-2 exports VITE_PORT only for a member that records one', () => {
  expect(renderDiscoveryModule({ ...ORDERS, vitePort: 5101 }, [ORDERS])).toContain(
    'export const VITE_PORT = 5101;',
  );
  expect(renderDiscoveryModule(ORDERS, [ORDERS])).not.toContain('export const VITE_PORT');
});

describe('renderDiscoveryModule', () => {
  it('exports the member own port', () => {
    const source = renderDiscoveryModule(ORDERS, [ORDERS]);
    expect(source).toContain(`export const ${SERVICE_PORT_EXPORT} = 3000;`);
  });

  it('names every sibling with its allocated port', () => {
    const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING, SHIPPING]);
    // The host is an environment read with the local address as its fallback:
    // inside a container 127.0.0.1 is the container itself, so a fixed value would
    // have every member dial ITSELF on its sibling's port.
    expect(source).toContain("host: process.env.BILLING_HOST || '127.0.0.1'");
    expect(source).toContain('port: 3001,');
    expect(source).toContain("host: process.env.SHIPPING_HOST || '127.0.0.1'");
    expect(source).toContain('port: 3002,');
  });

  // Discovery is for reaching OTHER services; a self-entry invites a service to
  // route a request back into its own process.
  it('excludes the member itself', () => {
    const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING]);
    expect(source).not.toContain(`'orders':`);
  });

  it('emits an empty map for a lone member', () => {
    const source = renderDiscoveryModule(ORDERS, [ORDERS]);
    expect(source).toContain(`export const ${SERVICE_ENDPOINTS_EXPORT} = {};`);
  });

  // Member order comes from a manifest a human may reorder, and `readdir`
  // ordering is filesystem-defined; without a sort a no-op regeneration would
  // show up as a diff.
  it('sorts siblings by name regardless of input order', () => {
    const forwards = renderDiscoveryModule(ORDERS, [ORDERS, BILLING, SHIPPING]);
    const backwards = renderDiscoveryModule(ORDERS, [SHIPPING, BILLING, ORDERS]);
    expect(forwards).toBe(backwards);
    expect(forwards.indexOf(`'billing'`)).toBeLessThan(forwards.indexOf(`'shipping'`));
  });

  it('does not mutate the caller member list', () => {
    const members = [SHIPPING, BILLING, ORDERS];
    renderDiscoveryModule(ORDERS, members);
    expect(members.map((m) => m.name)).toEqual(['shipping', 'billing', 'orders']);
  });

  // The header is the only thing that tells a developer this file is rewritten,
  // and the only place a project scaffolded before workspaces existed learns
  // the two lines to add.
  it('states that the CLI owns the file and how the config reads it', () => {
    const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING]);
    expect(source).toContain('The CLI owns this file');
    expect(source).toContain(
      `import { ${DISCOVERY_OPTIONS_EXPORT} } from '${DISCOVERY_SPECIFIER}';`,
    );
    expect(source).toContain(`ServiceDiscoveryPlugin(${DISCOVERY_OPTIONS_EXPORT}())`);
    expect(source).toContain(`import { ${SERVICE_PORT_EXPORT} } from '${DISCOVERY_SPECIFIER}';`);
  });

  // The generated comment says where to change the cluster domain — the SRV arm's
  // template is written with cluster.local into it.
  it('says the choice is the environment variable and the cluster domain is written into the template', () => {
    const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING]);
    expect(source).toContain('SETU_DISCOVERY');
    expect(source).toContain('POD_NAMESPACE');
    expect(source).toContain('_http._tcp.{service}-pods.<namespace>.svc.cluster.local');
    expect(source).toContain('cluster.local');
  });

  it('keeps SERVICE_ENDPOINTS exported for Compose and the dev runner', () => {
    expect(renderDiscoveryModule(ORDERS, [ORDERS])).toContain(
      `export const ${SERVICE_ENDPOINTS_EXPORT} = {}`,
    );
  });

  it('imports through the module own path', () => {
    expect(DISCOVERY_SPECIFIER).toBe(`./${DISCOVERY_MODULE}`);
  });

  // OBS-1's second door: a member name read back from a hand-edited manifest
  // becomes an object key here. Imported as a real module, the key must be the
  // name exactly and nothing in it may run.
  it('renders a hostile member name as a key, never as code', async () => {
    const hostile: WorkspaceMember = {
      name: "x':[],...(globalThis.PWNED='yes',{}),'y",
      port: 3009,
    };
    const source = renderDiscoveryModule(ORDERS, [ORDERS, hostile]);
    const body = source.slice(source.indexOf('export const'));
    const module = await importSource(
      `const Deno = { env: { get: (_: string) => undefined } };\n${body}`,
    );
    expect(Object.keys(module[SERVICE_ENDPOINTS_EXPORT] as object)).toEqual([hostile.name]);
    expect(Reflect.get(globalThis, 'PWNED')).toBeUndefined();
  });

  /**
   * Reads `discoveryOptions()` for the generated module under the given environment.
   *
   * @param source - The generated module's source
   * @param env - The environment the function reads (undefined removes it)
   * @returns The function's return value, untyped — a test asserts the shape
   */
  async function callDiscoveryOptions(
    source: string,
    env: Record<string, string | undefined>,
  ): Promise<Record<string, unknown>> {
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(env)) saved[key] = process.env[key];
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      const module = (await importSource(source)) as {
        discoveryOptions: () => Record<string, unknown>;
        SERVICE_ENDPOINTS: unknown;
      };
      return { ...module.discoveryOptions(), __services: module.SERVICE_ENDPOINTS };
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  describe('discoveryOptions()', () => {
    // The plan's negative test (Compose, the dev runner): with SETU_DISCOVERY
    // unset, the function returns exactly the static map of today.
    it('returns the static map of today when SETU_DISCOVERY is unset', async () => {
      const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING]);
      const options = await callDiscoveryOptions(source, {
        SETU_DISCOVERY: undefined,
        POD_NAMESPACE: undefined,
      });
      const { __services, ...rest } = options;
      expect(rest).toEqual({ provider: 'static', services: __services });
    });

    // The deployed arm: the namespace comes from the downward API, and the
    // template written into it carries the pods service's name.
    it('returns the SRV arm when SETU_DISCOVERY=dns', async () => {
      const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING]);
      const options = await callDiscoveryOptions(source, {
        SETU_DISCOVERY: 'dns',
        POD_NAMESPACE: 'acme-prod',
      });
      const { __services, ...rest } = options;
      expect(rest).toEqual({
        provider: 'dns',
        mode: 'srv',
        cacheTtlMs: 2000,
        domainTemplate: '_http._tcp.{service}-pods.acme-prod.svc.cluster.local',
      });
    });

    // A namespace it cannot read must refuse, not embed an empty one in the template.
    it('refuses rather than guessing an empty namespace', async () => {
      const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING]);
      const saved = process.env.POD_NAMESPACE;
      const savedDiscovery = process.env.SETU_DISCOVERY;
      delete process.env.POD_NAMESPACE;
      process.env.SETU_DISCOVERY = 'dns';
      try {
        const module = (await importSource(source)) as {
          discoveryOptions: () => unknown;
        };
        expect(() => module.discoveryOptions()).toThrowError(/POD_NAMESPACE/);
      } finally {
        if (saved === undefined) delete process.env.POD_NAMESPACE;
        else process.env.POD_NAMESPACE = saved;
        if (savedDiscovery === undefined) delete process.env.SETU_DISCOVERY;
        else process.env.SETU_DISCOVERY = savedDiscovery;
      }
    });

    // The same arm for an HTTP-only member — no template, target or refusal.
    it('returns the SRV arm for an HTTP-only member too', async () => {
      for (const source of [
        renderDiscoveryModule(ORDERS, [ORDERS, BILLING]),
        renderDiscoveryModule(ORDERS, [ORDERS]),
      ]) {
        const options = await callDiscoveryOptions(source, {
          SETU_DISCOVERY: 'dns',
          POD_NAMESPACE: 'acme-prod',
        });
        const { __services: _services, ...rest } = options;
        expect(rest.provider).toBe('dns');
        expect(rest.mode).toBe('srv');
      }
    });

    it('sets a short discovery cache only when the member has siblings to find', async () => {
      const withSiblings = await callDiscoveryOptions(
        renderDiscoveryModule(ORDERS, [ORDERS, BILLING]),
        {
          SETU_DISCOVERY: 'dns',
          POD_NAMESPACE: 'acme-prod',
        },
      );
      expect(withSiblings.cacheTtlMs).toBe(2000);
      const lone = await callDiscoveryOptions(renderDiscoveryModule(ORDERS, [ORDERS]), {
        SETU_DISCOVERY: 'dns',
        POD_NAMESPACE: 'acme-prod',
      });
      expect('cacheTtlMs' in lone).toBe(false);
    });

    // One read on every runtime: the Deno member renders the same bytes as the
    // Node member and reads the same choice through the same reader.
    it('renders the same choice for Deno members', async () => {
      const source = renderDiscoveryModule(ORDERS, [ORDERS, BILLING], workspaceProfile('deno'));
      expect(source).toContain('process.env.SETU_DISCOVERY');
      expect(source).toBe(renderDiscoveryModule(ORDERS, [ORDERS, BILLING]));
      const module = (await importSource(
        `const process = { env: { SETU_DISCOVERY: 'dns', POD_NAMESPACE: 'acme-prod' } };
` + source.slice(source.indexOf('export const')),
      )) as {
        discoveryOptions: () => { provider: string; domainTemplate?: string };
      };
      const options = module.discoveryOptions();
      expect(options.provider).toBe('dns');
      expect(options.domainTemplate).toBe('_http._tcp.{service}-pods.acme-prod.svc.cluster.local');
    });
  });
});
