import { describe, expect, it, vi } from 'vitest';

import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { Component, IMailer, IViewEngine } from '@setu-ts/common';

import { createProvider, MailPlugin } from '../../src/plugin/mail-plugin.ts';
import { LogProvider } from '../../src/providers/log-provider.ts';
import { SmtpProvider } from '../../src/providers/smtp-provider.ts';
import { SesProvider } from '../../src/providers/ses-provider.ts';
import { SendGridProvider } from '../../src/providers/sendgrid-provider.ts';
import type { MailProviderType, OutgoingMail } from '../../src/interfaces/index.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import manifest from '../../deno.json' with { type: 'json' };

describe('MailPlugin metadata', () => {
  it('exposes the expected plugin contract fields', () => {
    const plugin = MailPlugin();
    expect(plugin.name).toBe('mail-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toContain(CAPABILITIES.MAIL);
    // The VIEW edge is load-bearing: it orders a `CAPABILITIES.VIEW` provider
    // before this plugin so the register()-time engine lookup is a contract.
    expect(plugin.optionalDependencies).toEqual([CAPABILITIES.LOGGER, CAPABILITIES.VIEW]);
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
  });
});

describe('createProvider', () => {
  it('builds the matching provider for each id', () => {
    const { ctx } = createFakeContext();
    expect(createProvider('log', {}, ctx)).toBeInstanceOf(LogProvider);
    expect(createProvider('smtp', {}, ctx)).toBeInstanceOf(SmtpProvider);
    expect(createProvider('ses', {}, ctx)).toBeInstanceOf(SesProvider);
    expect(createProvider('sendgrid', {}, ctx)).toBeInstanceOf(SendGridProvider);
  });

  it('throws for an unsupported provider type', () => {
    const { ctx } = createFakeContext();
    expect(() => createProvider('smsx' as MailProviderType, {}, ctx)).toThrow(
      'Unsupported mail provider: smsx',
    );
  });
});

describe('MailPlugin creation — required provider target', () => {
  it('refuses smtp with no options, no host and no transport', () => {
    expect(() => MailPlugin({ provider: 'smtp' } as never)).toThrow(TypeError);
    expect(() => MailPlugin({ provider: 'smtp' } as never)).toThrow(/options\.host/);
    expect(() => MailPlugin({ provider: 'smtp', options: {} } as never)).toThrow(
      /options\.host.*options\.transport/,
    );
    expect(() => MailPlugin({ provider: 'smtp', options: { port: 587 } } as never)).toThrow(
      TypeError,
    );
  });
  it('accepts smtp with a host or a transport alone', () => {
    expect(() =>
      MailPlugin({ provider: 'smtp', options: { host: 'smtp.example.com' } }),
    ).not.toThrow();
    expect(() =>
      MailPlugin({
        provider: 'smtp',
        options: { transport: { sendMail: () => Promise.resolve({}) } },
      }),
    ).not.toThrow();
  });
  it('refuses an empty host from an unset variable, naming the option', () => {
    expect(() => MailPlugin({ provider: 'smtp', options: { host: '' } as never })).toThrow(
      TypeError,
    );
    expect(() => MailPlugin({ provider: 'smtp', options: { host: '' } as never })).toThrow(
      /'host'/,
    );
  });
  it('refuses sendgrid with no options, no apiKey, or an empty apiKey', () => {
    expect(() => MailPlugin({ provider: 'sendgrid' } as never)).toThrow(TypeError);
    expect(() => MailPlugin({ provider: 'sendgrid' } as never)).toThrow(/'apiKey'/);
    expect(() => MailPlugin({ provider: 'sendgrid', options: {} } as never)).toThrow(/'apiKey'/);
    expect(() => MailPlugin({ provider: 'sendgrid', options: { apiKey: '' } as never })).toThrow(
      /'apiKey'/,
    );
    expect(() => MailPlugin({ provider: 'sendgrid', options: { apiKey: 'key' } })).not.toThrow();
  });
  it('does not require a target from log or ses', () => {
    expect(() => MailPlugin({ provider: 'log' })).not.toThrow();
    expect(() => MailPlugin({ provider: 'ses' })).not.toThrow();
    expect(() => MailPlugin({ provider: 'ses', options: {} })).not.toThrow();
  });
});

describe('MailPlugin.register', () => {
  it('declares mail outside readiness while preserving its indicator', async () => {
    const fake = createFakeContext();
    const register = vi.spyOn(fake.ctx.health, 'register');
    await MailPlugin().register(fake.ctx);
    expect(register).toHaveBeenCalledWith(CAPABILITIES.MAIL, expect.any(Function), {
      readiness: false,
    });
    await Promise.all(fake.onCloseHandlers.map((hook) => hook()));
  });
  it('registers IMailer, a healthy indicator, an onClose, and logs (with logger)', async () => {
    const sunk: OutgoingMail[] = [];
    const fake = createFakeContext(true);
    const plugin = MailPlugin({
      provider: 'log',
      defaults: { from: 'noreply@x.com' },
      options: { sink: (m) => sunk.push(m) },
    });

    await plugin.register(fake.ctx);

    // Capability resolves to a working mailer.
    const mailer = fake.registered.get(CAPABILITIES.MAIL) as IMailer;
    await mailer.send({ to: 'u@x.com', subject: 'Hi', text: 'yo' });
    expect(sunk[0]?.from).toBe('noreply@x.com');

    // Health indicator reports up (provider connected during register).
    const health = await fake.healthIndicators.get(CAPABILITIES.MAIL)?.();
    expect(health?.status).toBe('up');
    expect(health?.data).toEqual({ provider: 'log', reachable: true });

    // The debug log was emitted.
    expect(fake.logs.some((l) => l.message === 'MailPlugin registered')).toBe(true);

    // onClose disconnects the provider (health then reports down).
    await Promise.all(fake.onCloseHandlers.map((h) => h()));
    const after = await fake.healthIndicators.get(CAPABILITIES.MAIL)?.();
    expect(after?.status).toBe('down');
  });

  it('registers without a logger present', async () => {
    const fake = createFakeContext(false);
    await MailPlugin({ provider: 'log' }).register(fake.ctx);
    expect(fake.registered.has(CAPABILITIES.MAIL)).toBe(true);
    expect(fake.logs).toHaveLength(0);
  });
});

describe('MailPlugin health indicator (M70c)', () => {
  it('reports up with reachable true when the provider is ready and reachable', async () => {
    const fake = createFakeContext();
    await MailPlugin({ provider: 'log' }).register(fake.ctx);
    const health = await fake.healthIndicators.get(CAPABILITIES.MAIL)?.();
    expect(health?.status).toBe('up');
    expect(health?.data).toEqual({ provider: 'log', reachable: true });
  });

  it('reports up with reachable unknown when the provider cannot probe', async () => {
    // An SMTP transport without verify(): absence, not false.
    const fake = createFakeContext();
    await MailPlugin({
      provider: 'smtp',
      options: {
        transport: {
          sendMail: () => Promise.resolve({}),
        } as unknown as import('../../src/interfaces/index.ts').ISmtpTransport,
      },
    }).register(fake.ctx);
    const health = await fake.healthIndicators.get(CAPABILITIES.MAIL)?.();
    expect(health?.status).toBe('up');
    expect(health?.data).toEqual({ provider: 'smtp', reachable: 'unknown' });
  });

  it('reports down with reachable false when ready but the backend is unreachable', async () => {
    // A SendGrid API that answers 503: reachable is false, so the indicator is down.
    const fake = createFakeContext();
    await MailPlugin({
      provider: 'sendgrid',
      options: {
        apiKey: 'key',
        http: (url: string) => {
          void url;
          return Promise.resolve(new Response(null, { status: 503 }));
        },
      },
    }).register(fake.ctx);
    const health = await fake.healthIndicators.get(CAPABILITIES.MAIL)?.();
    expect(health?.status).toBe('down');
    expect(health?.data).toEqual({ provider: 'sendgrid', reachable: false });
  });
});

describe('MailPlugin.register — component templates (M102)', () => {
  const Body: Component<{ name: string }> = (p) => `<p>${p.name}</p>`;

  it('refuses at register() a component template with no CAPABILITIES.VIEW provider', async () => {
    const fake = createFakeContext();
    const plugin = MailPlugin({
      provider: 'log',
      templates: { plain: { text: 'x' }, welcome: { view: Body } },
    });
    let caught: unknown;
    await Promise.resolve(plugin.register(fake.ctx)).catch((e: unknown) => {
      caught = e;
    });
    const message = (caught as Error).message;
    expect(message).toContain('Mail template "welcome" is a view component');
    expect(message).toContain('Register ViewPlugin from @setu-ts/view-plugin');
    expect(message).toContain('CAPABILITIES.VIEW');
    expect(message).toContain('or remove the component templates');
    // Nothing was registered: the refusal happened before the service existed.
    expect(fake.registered.has(CAPABILITIES.MAIL)).toBe(false);
  });

  it('refuses a template misconfiguration BEFORE the provider connects', async () => {
    // The refusal is configuration validation, so it must not depend on the
    // provider loading its SDK first. An injected transport missing `sendMail`
    // makes `connect()` throw; the developer must still see the template error.
    const fake = createFakeContext();
    const plugin = MailPlugin({
      provider: 'smtp',
      options: {
        transport: {} as unknown as import('../../src/interfaces/index.ts').ISmtpTransport,
      },
      templates: { welcome: { view: Body } },
    });
    let caught: unknown;
    await Promise.resolve(plugin.register(fake.ctx)).catch((e: unknown) => {
      caught = e;
    });
    expect((caught as Error).message).toContain('Mail template "welcome" is a view component');
  });

  it('resolves the registered view engine and renders component templates through it', async () => {
    const sunk: OutgoingMail[] = [];
    const fake = createFakeContext();
    const view: IViewEngine = {
      render: <P>(component: Component<P>, props: P) => `rendered:${String(component(props))}`,
    };
    fake.ctx.services.register(CAPABILITIES.VIEW, view);
    await MailPlugin({
      provider: 'log',
      defaults: { from: 'noreply@x.com' },
      templates: { welcome: { view: Body } },
      options: { sink: (m) => sunk.push(m) },
    }).register(fake.ctx);

    const mailer = fake.registered.get(CAPABILITIES.MAIL) as IMailer;
    await mailer.sendTemplate('welcome', { to: 'u@x.com', subject: 'Hi' }, { name: 'Ada' });
    expect(sunk[0]?.html).toBe('rendered:<p>Ada</p>');
  });

  it('performs no lookup and needs no view plugin when every template is a string', async () => {
    const fake = createFakeContext();
    expect(fake.ctx.services.has(CAPABILITIES.VIEW)).toBe(false);
    await MailPlugin({ provider: 'log', templates: { plain: { text: 'x' } } }).register(fake.ctx);
    expect(fake.registered.has(CAPABILITIES.MAIL)).toBe(true);
  });
});
