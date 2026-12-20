/**
 * Every local backing service the CLI writes into Compose publishes on loopback
 * only, and every host default that reaches one names `127.0.0.1`: the brokers,
 * Mailpit, the vector stores and the PostgreSQL database, iterated from their
 * specs, never listed by hand.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { MAIL_ENV, MAILPIT_BACKING } from '../../../src/commands/add.ts';
import { databaseConfig } from '../../../src/commands/add-database.ts';
import {
  POSTGRES_COMPOSE,
  VECTOR_STORE_COMPOSE,
  VECTOR_STORE_CONNECTION,
} from '../../../src/templates/vector-store-module.ts';
import { BROKERS, brokerSpec } from '../../../src/workspace/transport.ts';

const backings = [
  ...BROKERS.flatMap((name) => {
    const compose = brokerSpec(name).compose;
    return compose === undefined ? [] : [[`broker ${name}`, compose.services] as const];
  }),
  ['mailpit', MAILPIT_BACKING.compose.services] as const,
  ...Object.values(VECTOR_STORE_COMPOSE).map(
    (backing) => [`vector store ${backing.name}`, backing.compose.services] as const,
  ),
  ['postgres', POSTGRES_COMPOSE.compose.services] as const,
];

/** Every list entry under a `ports:` key of a Compose services fragment. */
function portEntries(services: string): readonly string[] {
  const entries: string[] = [];
  let indent: number | undefined;
  for (const line of services.split('\n')) {
    const key = /^(\s*)ports:\s*$/.exec(line);
    if (key !== null) {
      indent = key[1]!.length;
      continue;
    }
    if (indent === undefined) continue;
    const entry = /^(\s*)- (.+)$/.exec(line);
    if (entry !== null && entry[1]!.length > indent) entries.push(entry[2]!);
    else if (line.trim() !== '') indent = undefined;
  }
  return entries;
}

describe('local backing services', () => {
  it('covers every backing service that publishes a port', () => {
    expect(backings.filter(([, services]) => portEntries(services).length > 0).length).toBe(
      backings.length,
    );
    expect(backings.length).toBeGreaterThan(5);
  });

  it.each(backings)('%s publishes every port on 127.0.0.1 only', (_name, services) => {
    // Block-list short syntax only: a flow list (`ports: ['9090:9090']`) or the long
    // syntax would escape the per-entry check, so neither may appear at all.
    expect(services).not.toMatch(/^[ \t]*ports:[ \t]*\S/m);
    expect(services).not.toMatch(/^[ \t]*-?[ \t]*(?:target|published|host_ip):/m);
    for (const entry of portEntries(services)) expect(entry).toMatch(/^'127\.0\.0\.1:/);
  });

  it('points every host-side default at 127.0.0.1: brokers, vector stores and Mailpit', () => {
    const defaults: string[] = [];
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (typeof value === 'object' && value !== null)
        for (const [key, child] of Object.entries(value)) {
          if (key === 'localDefault' && typeof child === 'string') defaults.push(child);
          else collect(child);
        }
    };
    for (const name of BROKERS) collect(brokerSpec(name));
    collect(VECTOR_STORE_CONNECTION);
    // The PostgreSQL database's host-side default is the URL the .env pair gets.
    for (const arm of ['drizzle', 'prisma'] as const) {
      const config = databaseConfig(arm, 'postgresql');
      if (config !== undefined) defaults.push(config.localUrl);
    }
    // A bare host is not address-shaped, so Mailpit's SMTP_HOST is pinned outright.
    expect(MAIL_ENV['smtp']!.find((entry) => entry.name === 'SMTP_HOST')!.develop).toBe(
      '127.0.0.1',
    );
    expect(defaults.length).toBeGreaterThan(7);
    // A host-shaped default (an address, a URL, `host:port`) names loopback; a bare
    // value with no host (a Pub/Sub project id) is not an address at all.
    for (const value of defaults)
      if (/:\/\/|^[\w.-]+:\d+$|^\d+\.\d+\.\d+\.\d+$|sb:\/\//.test(value))
        expect(value, value).toMatch(/(?:^|\/\/|@)127\.0\.0\.1(?:[:;/]|$)/);
  });

  it('advertises and connects to 127.0.0.1, never localhost, from the host', () => {
    for (const name of BROKERS) {
      const spec = brokerSpec(name);
      expect(JSON.stringify(spec), name).not.toMatch(/localhost/);
    }
  });
});
