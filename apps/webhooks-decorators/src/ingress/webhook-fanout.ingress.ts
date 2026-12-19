import type { RegistryFactory } from '@setu-ts/common';
import { Subscription } from '@setu-ts/decorator-plugin';
import type { SubscriptionDefinition } from '@setu-ts/messaging-plugin';
import { webhookSubscription } from '../modules/deliveries/deliveries.wiring.ts';

/**
 * The fan-out ingress: on every committed `order.changed`, one delivery per
 * enabled endpoint. The `@Subscription()` method returns the same factory the
 * original's `MessagingPlugin({ subscriptions })` received; DecoratorPlugin
 * resolves it through the registry at `onInit` and subscribes the broker with
 * its inbox wiring and the post-commit enqueue wrapper.
 */
export class WebhookFanoutIngress {
  /**
   * Produces the fan-out subscription.
   *
   * @returns The subscription factory, resolved through the service registry
   */
  @Subscription()
  orders(): RegistryFactory<SubscriptionDefinition> {
    return webhookSubscription();
  }
}
