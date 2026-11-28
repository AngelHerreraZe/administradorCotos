import { z } from '@hono/zod-openapi';

export const MarcaQuery = z.object({
  host: z
    .string()
    .trim()
    .toLowerCase()
    .max(255)
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'Host inválido'),
});

export const MarcaDto = z
  .object({
    orgId: z.uuid(),
    nombre: z.string(),
    logoUrl: z.string().nullable(),
    colorPrimario: z.string().nullable(),
    colorSecundario: z.string().nullable(),
    faviconUrl: z.string().nullable(),
  })
  .openapi('Marca');
