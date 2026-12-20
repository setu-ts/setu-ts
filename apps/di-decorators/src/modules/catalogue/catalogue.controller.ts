import type { IRequestContext } from '@setu-ts/common';
import {
  Body,
  Controller,
  Ctx,
  Get,
  HttpCode,
  Inject,
  Param,
  Params,
  Post,
  ValidateBody,
} from '@setu-ts/decorator-plugin';
import { CreateProductBody, RenameProductBody } from './catalogue.schemas.ts';
import type { CatalogueService } from './catalogue.service.ts';
import { CATALOGUE_SERVICE } from './catalogue.service.ts';

/** The catalogue's HTTP surface over the decorated service. */
@Controller('/catalogue')
@Inject(CATALOGUE_SERVICE)
export class CatalogueController {
  constructor(private readonly catalogue: CatalogueService) {}

  /**
   * Reads one product through `@Cacheable`.
   *
   * @param id - Path parameter
   * @param ctx - Request context
   * @returns The product, or 404 when the id is unknown
   */
  @Get('/:id')
  @Params(Param('id'), Ctx())
  async show(id: string, ctx: IRequestContext): Promise<unknown> {
    const product = await this.catalogue.find(id);
    if (product === null) {
      return ctx.response.status(404).json({ error: `Product ${id} was not found.` });
    }
    return ctx.response.json(product);
  }

  /**
   * Creates a product through `@Transactional`; a blocked title answers 409.
   * `@ValidateBody` refuses a body that is not `{ id, title }` strings with 400
   * before the service runs.
   *
   * @param input - JSON body, validated
   * @param ctx - Request context
   * @returns 201 with the stored product, or 409 when refused
   */
  @Post('/')
  @HttpCode(201)
  @ValidateBody(CreateProductBody)
  @Params(Body<CreateProductBody>(), Ctx())
  async create(input: CreateProductBody, ctx: IRequestContext): Promise<unknown> {
    return ctx.response.json(await this.catalogue.save(input));
  }

  /**
   * Renames a product; `@CacheEvict` drops its cached read on success.
   *
   * @param id - Path parameter
   * @param body - JSON body carrying the new title, validated
   * @param ctx - Request context
   * @returns The renamed product, 404 when the id is unknown, or 409 for a blocked title
   */
  @Post('/:id/rename')
  @ValidateBody(RenameProductBody)
  @Params(Param('id'), Body<RenameProductBody>(), Ctx())
  async rename(id: string, body: RenameProductBody, ctx: IRequestContext): Promise<unknown> {
    const product = await this.catalogue.rename(id, body.title);
    if (product === null) {
      return ctx.response.status(404).json({ error: `Product ${id} was not found.` });
    }
    return ctx.response.json(product);
  }
}
