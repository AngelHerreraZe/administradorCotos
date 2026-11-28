import type { Prisma } from '@admcotos/db';
import { AppError } from '@admcotos/shared';
import type { z } from '@hono/zod-openapi';
import { generarLlave } from '../../lib/llaves.ts';
import type { CrearLlave, LlaveDto } from './schemas.ts';

const select = {
  id: true,
  nombre: true,
  keyPrefix: true,
  scopes: true,
  ipWhitelist: true,
  activo: true,
  createdAt: true,
} as const;

function aDto(r: Prisma.PartnerApiKeyGetPayload<{ select: typeof select }>): z.infer<typeof LlaveDto> {
  return {
    id: r.id,
    nombre: r.nombre,
    prefijo: r.keyPrefix,
    scopes: r.scopes,
    ips: r.ipWhitelist,
    activo: r.activo,
    createdAt: r.createdAt.toISOString(),
  };
}

/** `app.crear_llave_partner` (DEFINER, solo owner): usuario técnico + llave. El secreto sale una vez. */
export async function crear(
  tx: Prisma.TransactionClient,
  orgId: string,
  usuarioId: string,
  d: z.infer<typeof CrearLlave>,
  idempotencyKey?: string,
) {
  const { llave, hash, visible } = generarLlave('ac_live_');
  const clave = idempotencyKey ? `partner:${usuarioId}:${idempotencyKey}` : null;
  const [r] = await tx.$queryRaw<{ id: string; creada: boolean }[]>`
    SELECT id, creada FROM app.crear_llave_partner(${orgId}::uuid, ${d.nombre}, ${[...new Set(d.scopes)]}::text[],
           ${d.ips}::text[], ${hash}, ${visible}, ${clave})`;
  const fila = r ? await tx.partnerApiKey.findUnique({ where: { id: r.id }, select }) : null;
  if (!r || !fila) throw new AppError(422, 'llave_no_creada', 'No se pudo crear la llave');
  return { creada: r.creada, dato: { ...aDto(fila), llave: r.creada ? llave : null } };
}

/** Solo el dueño del despacho: cualquier otro rol (o despacho) recibe 403, no una lista vacía. */
export async function listar(tx: Prisma.TransactionClient, orgId: string) {
  const [perm] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT (${orgId}::uuid = ANY (app.orgs_owner())) AS ok`;
  if (!perm?.ok) throw new AppError(403, 'sin_permiso', 'Solo el dueño del despacho ve sus llaves');
  const filas = await tx.partnerApiKey.findMany({ where: { orgId }, orderBy: { createdAt: 'desc' }, select });
  return { datos: filas.map(aDto) };
}

export async function revocar(tx: Prisma.TransactionClient, id: string) {
  await tx.$executeRaw`SELECT app.revocar_llave_partner(${id}::uuid)`;
}
