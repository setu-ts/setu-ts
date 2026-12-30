/**
 * Type-level tests for the per-provider `MailPluginOptions` union.
 *
 * The assertions here are the COMPILATION itself: the workspace type-check
 * covers `test/`, so a `@ts-expect-error` that stops being an error fails the
 * gate. The runtime bodies exist only to give each case a home.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import type {
  ISmtpTransport,
  MailPluginOptions,
  MailProviderOptions,
} from '../../src/interfaces/index.ts';

const transport: ISmtpTransport = { sendMail: () => Promise.resolve({}) };

describe('MailPluginOptions — discriminated on provider', () => {
  it('accepts every documented arm', () => {
    const configurations: readonly MailPluginOptions[] = [
      {},
      { provider: 'log' },
      { provider: 'log', options: { sink: () => undefined } },
      { provider: 'smtp', options: { host: 'smtp.example.com' } },
      {
        provider: 'smtp',
        options: {
          host: 'smtp.example.com',
          port: 465,
          auth: { user: 'u', pass: 'p' },
          requireTls: true,
          tls: { minVersion: 'TLSv1.2' },
        },
      },
      { provider: 'smtp', options: { transport } },
      { provider: 'ses' },
      { provider: 'ses', options: { region: 'us-east-1' } },
      { provider: 'sendgrid', options: { apiKey: 'key' } },
      { provider: 'sendgrid', options: { apiKey: 'key', endpoint: 'https://x.test' } },
      {
        provider: 'log',
        defaults: { from: 'a@x.test' },
        templates: {},
        interceptors: [],
        events: {},
      },
    ];
    expect(configurations).toHaveLength(11);
  });

  it('rejects an unknown option key, naming that key', () => {
    const configuration: MailPluginOptions = {
      provider: 'smtp',
      options: {
        host: 'smtp.example.com',
        // @ts-expect-error bogus is not an SMTP option
        bogus: true,
      },
    };
    expect(configuration.provider).toBe('smtp');
  });

  it('requires options under the smtp arm', () => {
    // @ts-expect-error the smtp arm requires `options`
    const configuration: MailPluginOptions = { provider: 'smtp' };
    expect(configuration.provider).toBe('smtp');
  });

  it('requires a host or a transport under the smtp arm', () => {
    const configuration: MailPluginOptions = {
      provider: 'smtp',
      // @ts-expect-error neither `host` nor `transport` is given
      options: { port: 587 },
    };
    expect(configuration.provider).toBe('smtp');
  });

  it('rejects a host together with a transport', () => {
    const configuration: MailPluginOptions = {
      provider: 'smtp',
      // @ts-expect-error `host` and `transport` are alternative arms
      options: { host: 'smtp.example.com', transport },
    };
    expect(configuration.provider).toBe('smtp');
  });

  it('rejects connection options on the transport arm', () => {
    const configuration: MailPluginOptions = {
      provider: 'smtp',
      // @ts-expect-error `port` belongs to the host arm, not the transport arm
      options: { transport, port: 587 },
    };
    expect(configuration.provider).toBe('smtp');
  });

  it('requires options with an apiKey under the sendgrid arm', () => {
    // @ts-expect-error the sendgrid arm requires `options`
    const noOptions: MailPluginOptions = { provider: 'sendgrid' };
    expect(noOptions.provider).toBe('sendgrid');
    // @ts-expect-error the sendgrid arm requires `options.apiKey`
    const configuration: MailPluginOptions = {
      provider: 'sendgrid',
      options: {},
    };
    expect(configuration.provider).toBe('sendgrid');
  });

  it('rejects an option belonging to a DIFFERENT provider arm', () => {
    const configuration: MailPluginOptions = {
      provider: 'ses',
      // @ts-expect-error `apiKey` is a SendGrid option, not an SES one
      options: { apiKey: 'key' },
    };
    expect(configuration.provider).toBe('ses');
  });

  it('keeps the bare factory call compiling (log stays the default)', () => {
    expect(MailPlugin().name).toBe('mail-plugin');
    expect(MailPlugin({}).name).toBe('mail-plugin');
  });
});

describe('MailProviderOptions is the union of the four option objects', () => {
  it('accepts each provider option object', () => {
    const options: readonly MailProviderOptions[] = [
      {},
      { sink: () => undefined },
      { host: 'smtp.example.com' },
      { transport },
      { region: 'us-east-1' },
      { apiKey: 'key' },
    ];
    expect(options).toHaveLength(6);
  });
});
