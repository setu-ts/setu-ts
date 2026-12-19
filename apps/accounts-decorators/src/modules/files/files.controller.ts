/**
 * The guarded file routes: a signed-in user mints a short-lived signed link,
 * and only a request carrying a valid signature for the right method reaches
 * the download or the delete.
 *
 * @module
 */
import type { HandlerResult, IRequestContext, ISignedValues } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { requireAuth, requireSignedUrl } from '@setu-ts/auth-plugin';
import {
  Controller,
  Ctx,
  Delete,
  Get,
  Inject,
  Param,
  Params,
  Post,
  UseGuards,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { FileParams } from './files.schemas.ts';

/**
 * The file routes: the mint is signed in, and the download and the delete sit
 * behind the signed-URL guard, which binds the path, the query and the method.
 */
@Controller('/files')
@Inject(CAPABILITIES.SIGNED_VALUES)
export class FilesController {
  constructor(private readonly signedValues: ISignedValues) {}

  /**
   * Mints a short-lived signed link for `GET /files/:id`.
   *
   * @param id - The file id from the path
   * @param ctx - Request context
   * @returns 200 with the signed URL
   * @throws A `401` when no session is presented
   */
  @Post('/:id/link')
  @UseGuards(requireAuth())
  @ValidateParams(FileParams)
  @Params(Param('id'), Ctx())
  async createLink(id: string, ctx: IRequestContext): Promise<HandlerResult> {
    // Signed in: anyone with a session can mint a link, but only for GET.
    const url = await this.signedValues.signUrl(`/files/${id}`, { expiresIn: '10m' });
    return ctx.response.json({ url });
  }

  /**
   * Serves a file behind its signed link.
   *
   * @param id - The file id from the path
   * @param ctx - Request context
   * @returns 200 with the file contents
   * @throws A `403` for an altered, unsigned, expired or wrong-method link
   */
  @Get('/:id')
  @UseGuards(requireSignedUrl())
  @ValidateParams(FileParams)
  @Params(Param('id'), Ctx())
  read(id: string, ctx: IRequestContext): HandlerResult {
    // The guard binds the path, the query and the method: an altered link, a
    // missing signature, an expired one, or a GET link replayed on DELETE is
    // answered 403 before either handler runs.
    return ctx.response.json({ id, content: `The contents of ${id}.` });
  }

  /**
   * Deletes a file behind its signed link.
   *
   * @param id - The file id from the path
   * @param ctx - Request context
   * @returns 200 with the deleted id
   * @throws A `403` for an altered, unsigned, expired or wrong-method link
   */
  @Delete('/:id')
  @UseGuards(requireSignedUrl())
  @ValidateParams(FileParams)
  @Params(Param('id'), Ctx())
  remove(id: string, ctx: IRequestContext): HandlerResult {
    return ctx.response.json({ deleted: id });
  }
}
