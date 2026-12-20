import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import {
  ApiResponse,
  Body,
  Controller,
  Ctx,
  Get,
  Param,
  Params,
  Post,
  ValidateBody,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { z } from 'zod';
import { requireTenant } from '../tenant.ts';
import {
  CreateEndpointBody,
  EndpointParams,
  EndpointResponse,
  EndpointSecretResponse,
} from './endpoints.schemas.ts';
import {
  createEndpoint,
  endpointDeps,
  listEndpoints,
  rotateEndpoint,
} from './endpoints.service.ts';

/**
 * The endpoint routes, all tenant-scoped. `POST /endpoints` and
 * `POST /endpoints/:id/rotate` are the only responses that ever carry a
 * secret; `GET /endpoints` maps through {@linkcode toEndpointResponse}, which
 * has no secret field. Dependencies resolve per request, because registration
 * runs before `start()`.
 */
@Controller('/endpoints')
export class EndpointsController {
  /**
   * Registers an endpoint for the tenant, showing its secret once.
   *
   * @param ctx - The request context
   * @param body - The validated request body
   * @returns The created endpoint with its secret, as JSON
   */
  @Post('/')
  @ValidateBody(CreateEndpointBody)
  @ApiResponse({ status: 201, schema: EndpointSecretResponse })
  @Params(Ctx(), Body<CreateEndpointBody>())
  async create(ctx: IRequestContext, body: CreateEndpointBody): Promise<HandlerResult> {
    const endpoint = await createEndpoint(endpointDeps(ctx.services), requireTenant(ctx).id, body);
    return ctx.response.status(201).json({
      id: endpoint.id,
      url: endpoint.url,
      secret: endpoint.secret,
    });
  }

  /**
   * Rotates the endpoint's secret, showing the new one once.
   *
   * @param ctx - The request context
   * @param id - The validated endpoint id
   * @returns The rotated endpoint with its new secret, as JSON
   * @throws {import('@setu-ts/exceptions').HttpError} 404 when the id is not
   *   this tenant's, 409 inside the rotation window or on a concurrent rotation
   */
  @Post('/:id/rotate')
  @ValidateParams(EndpointParams)
  @ApiResponse({ status: 200, schema: EndpointSecretResponse })
  @Params(Ctx(), Param('id'))
  async rotate(ctx: IRequestContext, id: string): Promise<HandlerResult> {
    const endpoint = await rotateEndpoint(endpointDeps(ctx.services), requireTenant(ctx).id, id);
    return ctx.response.json({ id: endpoint.id, url: endpoint.url, secret: endpoint.secret });
  }

  /**
   * Lists the tenant's endpoints, newest first, without secrets.
   *
   * @param ctx - The request context
   * @returns The endpoint list as JSON
   */
  @Get('/')
  @ApiResponse({ status: 200, schema: z.array(EndpointResponse) })
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<HandlerResult> {
    return ctx.response.json(
      await listEndpoints(endpointDeps(ctx.services), requireTenant(ctx).id),
    );
  }
}
