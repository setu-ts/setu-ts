import { z } from 'zod';

/** The body of `POST /catalogue`: the product to stock. */
export const CreateProductBody = z.object({ id: z.string().min(1), title: z.string().min(1) });
export type CreateProductBody = z.infer<typeof CreateProductBody>;

/** The body of `POST /catalogue/:id/rename`: the new title. */
export const RenameProductBody = z.object({ title: z.string().min(1) });
export type RenameProductBody = z.infer<typeof RenameProductBody>;
