import type { Prisma, PrismaClient } from '@admcotos/db';
import { type EventoIot, eventosEnVentana, eventosParaSql, firmarListaBlanca } from '@admcotos/iot';
import { AppError } from '@admcotos/shared';
import type { z } from '@hono/zod-openapi';
import { generarLlave } from '../../lib/llaves.ts';
import { actualizarConRls, conIdempotencia, exigirMiembro } from '../../lib/prisma.ts';
import type { CrearDispositivo, DispositivoDto } from './schemas.ts';

const select = {
  id: true,
  cotoId: true,
  nombre: true,
  tipo: true,
  macAddress: true,
  estado: true,
  createdAt: true,
} as const;

function aDto(r: Prisma.DispositivoIotGetPayload<{ select: typeof select }>): z.infer<typeof DispositivoDto> {
  return {
    ...r,
    tipo: r.tipo as z.infer<typeof DispositivoDto>['tipo'],
    estado: r.estado as z.infer<typeof DispositivoDto>['estado'],
    createdAt: r.createdAt.toISOString(),
  };
}

/** Alta (RLS: administración). La llave se muestra una vez; en BD solo su SHA-256. */
export async function crear(
  tx: Prisma.TransactionClient,
  cotoId: string,
  usuarioId: string,
  datos: z.infer<typeof CrearDispositivo>,
  idempotencyKey?: string,
) {
  const clave = idempotencyKey ? `disp:${usuarioId}:${idempotencyKey}` : undefined;
  const { llave, hash } = generarLlave('ac_dev_');
  const res = await conIdempotencia(
    tx,
    clave,
    () =>
      tx.dispositivoIot.create({
        data: {
          cotoId,
          nombre: datos.nombre,
          tipo: datos.tipo,
          apiKeyHash: hash,
          ...(datos.macAddress ? { macAddress: datos.macAddress } : {}),
          ...(clave ? { claveIdempotencia: clave } : {}),
        },
        select,
      }),
    () =>
      clave ? tx.dispositivoIot.findUnique({ where: { claveIdempotencia: clave }, select }) : Promise.resolve(null),
  );
  return { creado: res.creado, dato: { ...aDto(res.dato), llave: res.creado ? llave : null } };
}

/** RLS: caseta y administración ven los dispositivos de su coto. */
export async function listar(tx: Prisma.TransactionClient, cotoId: string) {
  await exigirMiembro(tx, cotoId);
  const filas = await tx.dispositivoIot.findMany({ where: { cotoId }, orderBy: { createdAt: 'asc' }, select });
  return { datos: filas.map(aDto) };
}

export async function revocar(tx: Prisma.TransactionClient, id: string) {
  const d = await tx.dispositivoIot.findUnique({ where: { id }, select: { estado: true } });
  if (!d) throw new AppError(404, 'dispositivo_no_encontrado', 'Dispositivo no encontrado');
  if (d.estado === 'revocado') throw new AppError(409, 'estado_invalido', 'El dispositivo ya estaba revocado');
  return aDto(
    await actualizarConRls(() => tx.dispositivoIot.update({ where: { id }, data: { estado: 'revocado' }, select })),
  );
}

// ─── Rutas del hub: la llave del dispositivo es la credencial (sin JWT ni usuario). ───
// Igual que la resolución de usuario y los webhooks, corren fuera de withTenant: solo llaman
// funciones DEFINER que reciben el hash de la llave y se acotan al coto del dispositivo.

export async function dispositivoPorLlave(prisma: PrismaClient, hash: string) {
  const [d] = await prisma.$queryRaw<{ dispositivo_id: string; coto_id: string }[]>`
    SELECT dispositivo_id, coto_id FROM app.dispositivo_por_llave(${hash})`;
  return d ?? null;
}

export async function registrarEventos(prisma: PrismaClient, hash: string, eventos: EventoIot[], ahora = Date.now()) {
  if (!eventosEnVentana(eventos, ahora))
    throw new AppError(422, 'fecha_invalida', 'Hay eventos con fecha fuera de los últimos 30 días');
  const [r] = await prisma.$queryRaw<{ recibidos: number; nuevos: number }[]>`
    SELECT recibidos, nuevos FROM app.registrar_eventos_iot(${hash}, ${eventosParaSql(eventos)}::jsonb)`;
  return r ?? { recibidos: eventos.length, nuevos: 0 };
}

export async function listaBlanca(
  prisma: PrismaClient,
  hash: string,
  disp: { dispositivo_id: string; coto_id: string },
  llavePrivadaPem: string,
) {
  const pases = await prisma.$queryRaw<
    {
      token_hash: string;
      codigo: string | null;
      valido_desde: Date;
      valido_hasta: Date | null;
      usos_restantes: number | null;
    }[]
  >`SELECT token_hash, codigo, valido_desde, valido_hasta, usos_restantes FROM app.lista_blanca_iot(${hash})`;
  return firmarListaBlanca(
    {
      cotoId: disp.coto_id,
      dispositivoId: disp.dispositivo_id,
      pases: pases.map((p) => ({
        tokenHash: p.token_hash,
        codigo: p.codigo,
        validoDesde: p.valido_desde.toISOString(),
        validoHasta: p.valido_hasta?.toISOString() ?? null,
        usosRestantes: p.usos_restantes,
      })),
    },
    llavePrivadaPem,
  );
}
