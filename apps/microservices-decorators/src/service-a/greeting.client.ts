import { CAPABILITIES } from '@setu-ts/common';
import type { IMessageBroker, IServiceDiscovery, IServiceRegistry } from '@setu-ts/common';
import { discoveryFetch } from '@setu-ts/service-discovery-plugin';
import { GREETING_TOPIC, SERVICE_B } from '../greeting.contract.ts';
import type { GreetingReply, GreetingRequest } from '../greeting.contract.ts';

/** Resolves service B through discovery and asks its HTTP route for a greeting. */
export async function greetOverHttp(services: IServiceRegistry): Promise<string> {
  const discovery = services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
  // Reports the outcome, so an instance that keeps failing is taken out of use.
  const response = await discoveryFetch(discovery, SERVICE_B, '/hello');
  if (!response.ok) throw new Error(`${SERVICE_B} returned ${response.status}.`);
  const { greeting } = (await response.json()) as Partial<GreetingReply>;
  if (greeting === undefined) throw new Error(`${SERVICE_B} returned no greeting.`);
  return greeting;
}

/** Asks service B for a greeting through the shared broker. */
export async function greetOverBroker(services: IServiceRegistry): Promise<string> {
  const broker = services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
  const reply = await broker.request<GreetingRequest, GreetingReply>(GREETING_TOPIC, {
    name: 'service-a',
  });
  return reply.greeting;
}
