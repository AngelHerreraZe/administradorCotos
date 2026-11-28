import { z } from '@hono/zod-openapi';

export const OrgParam = z.object({ orgId: z.uuid() });
export const LlaveParam = z.object({ id: z.uuid() });
const Ip = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

export const CrearLlave = z
  .object({
    nombre: z.string().trim().min(1).max(100),
    /** `write` permite métodos distintos de GET; la RLS del rol org_admin decide el resto. */
    scopes: z
      .array(z.enum(['read', 'write']))
      .min(1)
      .max(2)
      .default(['read']),
    /** Obligatoria: la llave entra con aal2 solo desde estas IPs o redes. */
    ips: z.array(Ip).min(1).max(20),
  })
  .strict()
  .openapi('CrearLlavePartner');

export const LlaveDto = z
  .object({
    id: z.uuid(),
    nombre: z.string(),
    prefijo: z.string(),
    scopes: z.array(z.string()),
    ips: z.array(z.string()),
    activo: z.boolean(),
    createdAt: z.string(),
  })
  .openapi('LlavePartner');

export const LlaveCreada = LlaveDto.extend({
  llave: z.string().nullable().openapi({ description: 'Solo al crear; en un reintento idempotente es null.' }),
}).openapi('LlavePartnerCreada');
