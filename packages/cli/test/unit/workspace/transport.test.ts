import { describe, expect, it } from 'vitest';
import {
  BROKERS,
  brokerSpec,
  DEFAULT_BROKER,
  getBroker,
  listBrokers,
  renderConnection,
  renderConfigConnection,
} from '../../../src/workspace/transport.ts';

/** Every broker spec, in registry order. */
function listSpecs() {
  return BROKERS.map((name) => brokerSpec(name));
}
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';

describe('config connection reads', () => {
  for (const spec of listSpecs().filter((arm) => arm.connection !== undefined)) {
    it(`reads ${spec.name} with its default and an override`, () => {
      const connection = spec.connection!;
      for (const override of [undefined, 'override']) {
        const rendered = renderConfigConnection(connection, override);
        expect(rendered).toContain(`config.get<string>('${connection.variable}') ||`);
        expect(rendered).toContain(`'${connection.variable}'`);
        expect(rendered).toContain(`'${override ?? connection.localDefault}'`);
        expect(rendered.includes('\n')).toBe(spec.name === 'service-bus' && override === undefined);
      }
    });
  }
  it('escapes quotes, backslashes and line terminators in a default', () => {
    expect(
      renderConfigConnection({
        variable: 'URL',
        localDefault: "a'b\\c\nd\r",
        urlOverridable: true,
      }),
    ).toBe("config.get<string>('URL') || 'a\\'b\\\\c\\nd\\r'");
  });
  // M140b V12-124: `config.get`'s `default` applies only to an ABSENT key, and a
  // copied `.env.example` sets the key to ''. The rendered read is evaluated
  // against a config holding '', unset, and a real value.
  it('falls back when the configured value is empty, not only when it is absent', () => {
    const rendered = renderConfigConnection({
      variable: 'REDIS_URL',
      localDefault: 'redis://127.0.0.1:6379',
      urlOverridable: true,
    });
    const evaluate = (values: Readonly<Record<string, string>>): string => {
      const config = { get: <T>(key: string): T | undefined => values[key] as T | undefined };
      const read = /^config\.get<string>\('([A-Z_]+)'\) \|\| '(.*)'$/.exec(rendered);
      expect(read, rendered).not.toBeNull();
      return config.get<string>(read![1]!) || read![2]!;
    };
    expect(evaluate({ REDIS_URL: '' })).toBe('redis://127.0.0.1:6379');
    expect(evaluate({})).toBe('redis://127.0.0.1:6379');
    expect(evaluate({ REDIS_URL: 'redis://cache:6379' })).toBe('redis://cache:6379');
  });
  // The overflowing shape is what `deno fmt` prints (measured M140b on the Service
  // Bus emulator default): the operator ends the first line and the fallback
  // continues two columns past the property. npm targets are reformatted by Prettier.
  it('continues the fallback two columns past the property when the read overflows', () => {
    const long = 'x'.repeat(90);
    const value = renderConfigConnection(
      { variable: 'URL', localDefault: long, urlOverridable: true },
      undefined,
      28,
      8,
    );
    expect(value).toBe(`config.get<string>('URL') ||\n          '${long}'`);
  });
});

describe('the broker registry', () => {
  it('lists every declared broker, in order, and accepts every one as --broker', () => {
    expect(listSpecs().map((t) => t.name)).toEqual([...BROKERS]);
    expect(listBrokers()).toEqual([...BROKERS]);
  });

  // M138: `http` and `grpc` say how a service is called (`rpc.ts`), not which bus
  // it publishes to, so neither is a broker.
  it('defaults to the in-memory broker and knows no call style', () => {
    expect(DEFAULT_BROKER).toBe('memory');
    expect(getBroker('http')).toBeUndefined();
    expect(getBroker('grpc')).toBeUndefined();
  });

  it('resolves every name it declares', () => {
    for (const name of BROKERS) {
      expect(brokerSpec(name).name).toBe(name);
    }
  });

  it('misses cleanly on an inherited property name', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(getBroker(name)).toBeUndefined();
    }
  });

  it('misses on an unknown name', () => {
    expect(getBroker('carrier-pigeon')).toBeUndefined();
  });

  // Every broker arm must render a literal the plugin's discriminated union
  // accepts. The GENERATED project is where that is really proven (the e2e
  // type-checks it); this pins the shape so a typo is caught here first.
  describe('the broker arms', () => {
    const brokers = listSpecs().filter((t) => t.messagingArgs !== undefined);

    it('is exactly the set with a connection value', () => {
      expect(brokers.map((t) => t.name)).toEqual([
        'redis',
        'rabbitmq',
        'nats',
        'kafka',
        'pubsub',
        'service-bus',
      ]);
      // Both or neither. `member-host.ts` renders arguments only when the pair is
      // present, so an arm declaring one without the other would silently leave
      // its members on the in-process broker.
      for (const broker of brokers) {
        expect(broker.connection).toBeDefined();
      }
    });

    it('names the discriminant the messaging plugin expects', () => {
      expect(brokerSpec('redis').messagingArgs?.('CONN')).toBe(
        "{ broker: 'redis-streams', url: CONN }",
      );
      expect(brokerSpec('rabbitmq').messagingArgs?.('CONN')).toBe(
        "{ broker: 'rabbitmq', url: CONN }",
      );
      // V9-17: the stream subject set is mandatory — the broker has no default
      // and creates nothing without it — and the fixed `app` scope is what lets
      // every workspace member share one MESSAGING stream.
      expect(brokerSpec('nats').messagingArgs?.('CONN')).toBe(
        "{\n        broker: 'nats',\n        url: CONN,\n        streamSubjects: ['app.>', 'rr.req.app.>', 'rr.inbox.>'],\n      }",
      );
      expect(brokerSpec('pubsub').messagingArgs?.('CONN')).toContain("broker: 'pubsub'");
      expect(brokerSpec('pubsub').messagingArgs?.('CONN')).toContain('projectId: CONN');
      expect(brokerSpec('service-bus').messagingArgs?.('CONN')).toContain("broker: 'service-bus'");
      expect(brokerSpec('service-bus').messagingArgs?.('CONN')).toContain('connectionString: CONN');
    });

    // Kafka is the one arm whose option is a LIST, not a `url` — rendering it
    // like the others would produce a literal the union rejects.
    it('renders kafka as a broker list, not a url', () => {
      // Broken across lines because this is the ONE arm nesting the connection
      // inside a bracket. A multi-line connection goes in unshifted: `deno fmt`
      // keeps a logical-or continuation at the element's column (ten) inside an
      // array, which is where `envRead` already puts it.
      expect(brokerSpec('kafka').messagingArgs?.('CONN')).toBe(
        "{\n        broker: 'kafka',\n        brokers: [\n          CONN,\n        ],\n      }",
      );
      expect(brokerSpec('kafka').messagingArgs?.('A ||\n          B')).toBe(
        "{\n        broker: 'kafka',\n        brokers: [\n          A ||\n          B,\n        ],\n      }",
      );
    });

    // The whole point of the connection indirection: a literal endpoint is
    // unreachable from inside a container, where loopback is the container itself.
    it('reads its connection value from the environment, with the local fallback', () => {
      const redis = brokerSpec('redis').connection;
      // One read on every runtime, on ONE line: Deno and Node render the same
      // bytes, and the form Prettier keeps is the form `deno fmt` keeps.
      const read = `process.env.REDIS_URL || 'redis://127.0.0.1:6379'`;
      expect(renderConnection(redis!, workspaceProfile('deno'))).toBe(read);
      expect(renderConnection(redis!, workspaceProfile('node'))).toBe(read);
      // `--transport-url` replaces the FALLBACK, not the variable: an override
      // still has to lose to the environment inside a deployed stack.
      expect(
        renderConnection(redis!, workspaceProfile('deno'), 'redis://elsewhere:6379'),
      ).toContain('process.env.REDIS_URL');
      expect(
        renderConnection(redis!, workspaceProfile('deno'), 'redis://elsewhere:6379'),
      ).toContain('redis://elsewhere:6379');
    });

    // A GCP project id is a name and a Service Bus connection string carries a
    // key; neither is a URL, so `--transport-url` is refused for both rather than
    // stored as something no generated config addresses.
    it('marks the two cloud arms as not URL-overridable', () => {
      expect(brokerSpec('pubsub').connection?.urlOverridable).toBe(false);
      expect(brokerSpec('service-bus').connection?.urlOverridable).toBe(false);
      for (const name of ['redis', 'rabbitmq', 'nats', 'kafka'] as const) {
        expect(brokerSpec(name).connection?.urlOverridable).toBe(true);
      }
    });

    // The emulator fallback is what makes a scaffolded workspace run with no
    // configuration at all, so it must be the vendor's documented value.
    it('falls back to the vendors local emulator settings', () => {
      expect(brokerSpec('pubsub').connection?.localDefault).toBe('setu-local');
      expect(brokerSpec('service-bus').connection?.localDefault).toContain(
        'UseDevelopmentEmulator=true',
      );
      // Both carry an operational fact a developer cannot guess: Pub/Sub does not
      // create topics, and the Service Bus emulator declares its topics from the
      // shipped config file and nothing else.
      expect(brokerSpec('pubsub').connection?.note).toContain('Topics are NOT');
      expect(brokerSpec('service-bus').connection?.note).toContain(
        'declares topics only from `docker/servicebus-config.json`',
      );
      // The NATS note states the scope every topic must use, the stream the
      // broker creates, and the one setting outside the set.
      expect(brokerSpec('nats').connection?.note).toContain('must start with `app.`');
      expect(brokerSpec('nats').connection?.note).toContain('MESSAGING');
      expect(brokerSpec('nats').connection?.note).toContain("topic: 'app.orders.realtime'");
    });

    // §3.16: the note now names how request-reply reaches the emulator — the
    // broker creates its reply subscriptions through the administration
    // endpoint — and what happens without the variable.
    it('tells the Service Bus member how request-reply reaches the emulator', () => {
      const note = brokerSpec('service-bus').connection?.note ?? '';
      expect(note).toContain(
        'The emulator declares topics only from `docker/servicebus-config.json`',
      );
      expect(note).toContain(
        'the broker creates its reply subscriptions through the administration endpoint on 5300',
      );
      expect(note).toContain('which `SERVICE_BUS_ADMIN_CONNECTION_STRING` points at');
      expect(note).toContain('`ReplyInboxUnavailableError`');
      expect(note).toContain(
        'every topic a member consumes as a shared group needs a subscription there with the name of its queue',
      );
    });

    // §3.16: the `emulator` field is a list, so one connection can carry the
    // Pub/Sub host and the Service Bus administration string through one
    // mechanism, each entry with its own description.
    it('carries the Pub/Sub host and the Service Bus administration string as emulator entries', () => {
      expect(brokerSpec('pubsub').connection?.emulator).toEqual([
        {
          variable: 'PUBSUB_EMULATOR_HOST',
          localDefault: '127.0.0.1:8085',
          description:
            'PUBSUB_EMULATOR_HOST points the SDK at the emulator and skips authentication. ' +
            'Remove it to reach real Google Cloud.',
        },
      ]);
      const bus = brokerSpec('service-bus').connection?.emulator;
      expect(bus?.map((entry) => entry.variable)).toEqual(['SERVICE_BUS_ADMIN_CONNECTION_STRING']);
      expect(bus?.[0]?.option).toBe('adminConnectionString');
      expect(bus?.[0]?.description).toContain('SERVICE_BUS_ADMIN_CONNECTION_STRING');
      // Arms without an SDK emulator setting declare none.
      for (const broker of ['redis', 'rabbitmq', 'nats', 'kafka'] as const) {
        expect(brokerSpec(broker).connection?.emulator, broker).toBeUndefined();
      }
    });
  });

  // A transport that rewrites a member's broker wiring but starts no broker is
  // exactly the state every broker arm was in before this: a README naming an
  // endpoint nothing served.
  describe('the Compose backing', () => {
    it('is declared by every transport with a connection', () => {
      for (const transport of listSpecs()) {
        if (transport.connection === undefined) {
          expect(transport.compose).toBeUndefined();
          continue;
        }
        expect(transport.compose).toBeDefined();
        expect(transport.compose?.services).toContain('image:');
        expect(transport.compose?.dependsOn.length).toBeGreaterThan(0);
      }
    });

    // Compose REFUSES to start a stack whose dependency is waited on with
    // `service_healthy` and has no healthcheck, so the two must agree.
    it('waits on service_healthy only where a healthcheck exists', () => {
      for (const transport of listSpecs()) {
        const backing = transport.compose;
        if (backing === undefined) continue;
        if (backing.condition === 'service_healthy') {
          expect(backing.services).toContain('healthcheck:');
        }
      }
    });

    // Inside the stack the broker is reachable by SERVICE NAME, never by the
    // loopback address baked in for a developer running `deno task dev`. The
    // emulator values sit in the Compose-only map beside the rest.
    it('overrides the connection variable with the service name', () => {
      for (const transport of listSpecs()) {
        const backing = transport.compose;
        if (backing === undefined) continue;
        const values = Object.values({ ...backing.memberEnv, ...backing.composeOnlyEnv });
        expect(values.length).toBeGreaterThan(0);
        for (const value of values) expect(value).not.toContain('127.0.0.1');
      }
    });

    // The emulator creates no entities at run time, so its entity list has to
    // ship: the reply topic, with NO subscriptions — the broker creates its
    // reply inboxes through the administration endpoint at run time.
    it('ships the Service Bus reply topic, without subscriptions', () => {
      const files = brokerSpec('service-bus').compose?.files ?? [];
      expect(files.map((f) => f.path)).toEqual(['docker/servicebus-config.json']);
      const config = JSON.parse(files[0]?.contents ?? '{}') as {
        UserConfig: { Namespaces: { Topics: unknown[] }[] };
      };
      const topics = config.UserConfig.Namespaces[0]?.Topics ?? [];
      expect(topics).toContainEqual({ Name: 'messaging.replies' });
      // The shared-group example stays: the broker creates only fan-out and reply
      // subscriptions, so a shared subscribe needs the default group declared.
      expect(topics).toContainEqual({
        Name: 'orders.created',
        Properties: { DefaultMessageTimeToLive: 'PT1H' },
        Subscriptions: [
          {
            Name: 'messaging-consumers',
            Properties: { LockDuration: 'PT1M', MaxDeliveryCount: 10 },
          },
        ],
      });
    });

    // §3.16: both images are pinned to the newest published versions, never
    // `:latest` — the SQL sidecar is the 2022 CU tag, because Azure SQL Edge
    // is retired.
    it('pins the Service Bus emulator and its SQL sidecar', () => {
      const services = brokerSpec('service-bus').compose?.services ?? '';
      expect(services).toContain(
        'image: mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1',
      );
      expect(services).toContain('image: mcr.microsoft.com/mssql/server:2022-CU28-ubuntu-22.04');
      expect(services).not.toContain('azure-sql-edge');
      expect(services).not.toContain(':latest');
    });

    // §3.16: the administration endpoint is published beside the data endpoint,
    // each overridable by its own host port.
    it('publishes the Service Bus administration port beside the data port', () => {
      const services = brokerSpec('service-bus').compose?.services ?? '';
      expect(services).toContain(`- '127.0.0.1:\${SERVICE_BUS_PORT:-5672}:5672'`);
      expect(services).toContain(`- '127.0.0.1:\${SERVICE_BUS_ADMIN_PORT:-5300}:5300'`);
    });

    // §3.16: the administration connection is an emulator-class variable: the
    // local dotenv points at 127.0.0.1:5300, and the Compose member at the
    // servicebus service's 5300.
    it('writes the Service Bus administration connection for the local stack', () => {
      const connection = brokerSpec('service-bus').connection!;
      const admin = connection.emulator?.find((entry) => entry.option !== undefined);
      expect(admin?.variable).toBe('SERVICE_BUS_ADMIN_CONNECTION_STRING');
      expect(admin?.localDefault).toBe(
        'Endpoint=sb://127.0.0.1:5300;SharedAccessKeyName=RootManageSharedAccessKey;' +
          'SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;',
      );
      const composeEnv = brokerSpec('service-bus').compose?.composeOnlyEnv ?? {};
      expect(composeEnv['SERVICE_BUS_ADMIN_CONNECTION_STRING']).toBe(
        'Endpoint=sb://servicebus:5300;SharedAccessKeyName=RootManageSharedAccessKey;' +
          'SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;',
      );
    });

    // §3.16: every emulator value the arms set today moves to the Compose-only
    // map, beside the new administration string; `memberEnv` — which the
    // Kubernetes ConfigMap reads — keeps only the non-emulator defaults.
    it('moves every emulator value out of memberEnv, into the Compose-only map', () => {
      for (const broker of ['pubsub', 'service-bus'] as const) {
        expect(Object.keys(brokerSpec(broker).compose?.memberEnv ?? {}), broker).toEqual([]);
      }
      expect(brokerSpec('pubsub').compose?.composeOnlyEnv).toEqual({
        PUBSUB_EMULATOR_HOST: 'pubsub:8085',
      });
      const bus = brokerSpec('service-bus').compose?.composeOnlyEnv ?? {};
      expect(bus['SERVICE_BUS_CONNECTION_STRING']).toBe(
        'Endpoint=sb://servicebus;SharedAccessKeyName=RootManageSharedAccessKey;' +
          'SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;',
      );
    });
  });

  // `memory` exists so the in-process default is a CHOICE rather than a
  // surprise: it is what the microservice template already does, named.
  it('leaves memory as the plugin own default', () => {
    expect(brokerSpec('memory').messagingArgs).toBeUndefined();
    expect(brokerSpec('memory').connection).toBeUndefined();
  });

  it('gives every broker a description for the help text', () => {
    for (const transport of listSpecs()) {
      expect(transport.description.length).toBeGreaterThan(10);
    }
  });
});

// X2-3. `--transport rabbitmq` rewrote MessagingPlugin correctly and then left
// `QueuePlugin()` on the memory adapter — so in the one template built for
// distributed work, background jobs were process-local: lost on restart,
// invisible to a second replica, and unaffected by the broker the workspace was
// explicitly pointed at.
describe('the queue arm of a transport', () => {
  /** The adapters `QueueAdapterType` supports, from the queue plugin's source. */
  const QUEUE_CAPABLE = ['redis', 'rabbitmq'] as const;

  for (const name of QUEUE_CAPABLE) {
    it(`derives a ${name} queue adapter from the transport`, () => {
      const spec = brokerSpec(name);
      expect(spec.queueArgs).toBeDefined();
      expect(spec.queueArgs?.('CONNECTION')).toContain(`adapter: '${name}'`);
      // The SAME connection value the broker uses — one datum, so a workspace
      // cannot point its queue at a different server than its bus.
      expect(spec.queueArgs?.('CONNECTION')).toContain('url: CONNECTION');
    });
  }

  it('leaves the queue on memory for a transport the queue cannot serve', () => {
    // `QueueAdapterType` is 'memory' | 'redis' | 'rabbitmq' | 'sqs', so these
    // brokers have no queue adapter at all. Keeping the in-memory default is the
    // honest outcome; inventing one would be a silently wrong backend.
    for (const name of ['nats', 'kafka', 'pubsub', 'service-bus'] as const) {
      expect(brokerSpec(name).queueArgs).toBeUndefined();
    }
  });

  it('declares a connection wherever it declares queue arguments', () => {
    // Same pairing the messaging arm is held to: an arm with arguments but no
    // connection would render `url: undefined` into a member's config.
    for (const name of listSpecs()) {
      const spec = brokerSpec(name.name);
      if (spec.queueArgs === undefined) continue;
      expect(spec.connection).toBeDefined();
    }
  });
});
