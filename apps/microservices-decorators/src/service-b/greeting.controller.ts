import { Controller, Get } from '@setu-ts/decorator-plugin';
import { greetingFor } from '../greeting.contract.ts';
import type { GreetingReply } from '../greeting.contract.ts';

/** Service B's HTTP greeting, the route service A reaches through discovery. */
@Controller('/hello')
export class GreetingController {
  /**
   * Answers the greeting service A asks for.
   *
   * @returns The greeting, serialized as JSON
   */
  @Get('/')
  hello(): GreetingReply {
    return greetingFor('service-a');
  }
}
