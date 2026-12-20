import { Respond } from '@setu-ts/decorator-plugin';
import { GREETING_TOPIC, greetingFor } from '../greeting.contract.ts';
import type { GreetingReply, GreetingRequest } from '../greeting.contract.ts';

/**
 * Answers brokered greeting requests. The decorator plugin calls
 * `broker.respond(GREETING_TOPIC, …)` at `onInit`, so the responder is live
 * from `start()` and is released when the application stops; the method's
 * return value is the reply the requesting service receives.
 */
export class GreetingResponderIngress {
  /**
   * Builds the reply to one greeting request.
   *
   * @param request - The requesting service's name
   * @returns The greeting
   */
  @Respond(GREETING_TOPIC)
  greet(request: GreetingRequest): GreetingReply {
    return greetingFor(request.name);
  }
}
