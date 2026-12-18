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
} from '@setu-ts/decorator-plugin';
import type { CatalogueService, Product } from './catalogue.service.ts';
import { CATALOGUE_SERVICE } from './catalogue.service.ts';

/** The body of the create and rename routes. */
interface TitleBody {
  readonly title: string;
}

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
   *
   * @param input - JSON body
   * @param ctx - Request context
   * @returns 201 with the stored product, or 409 when refused
   */
  @Post('/')
  @HttpCode(201)
  @Params(Body<Product>(), Ctx())
  async create(input: Product, ctx: IRequestContext): Promise<unknown> {
    return ctx.response.json(await this.catalogue.save(input));
  }

  /**
   * Renames a product; `@CacheEvict` drops its cached read on success.
   *
   * @param id - Path parameter
   * @param body - JSON body carrying the new title
   * @param ctx - Request context
   * @returns The renamed product, or 404 when the id is unknown
   */
  @Post('/:id/rename')
  @Params(Param('id'), Body<TitleBody>(), Ctx())
  async rename(id: string, body: TitleBody, ctx: IRequestContext): Promise<unknown> {
    const product = await this.catalogue.rename(id, body.title);
    if (product === null) {
      return ctx.response.status(404).json({ error: `Product ${id} was not found.` });
    }
    return ctx.response.json(product);
  }
}
