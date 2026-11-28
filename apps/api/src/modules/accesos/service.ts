import crypto from 'node:crypto';
import type { Prisma } from '@admcotos/db';
import { AppError } from '@admcotos/shared';
import type { z } from '@hono/zod-openapi';
import { actualizarConRls, conIdempotencia, esErrorPrisma } from '../../lib/prisma.ts';
import type { CrearPase, Esperado, PaseDto, RegistroManual, ResultadoValidacion, ValidarAcceso } from './schemas.ts';

const select = {
  id: true,
  unidadId: true,
  nombreInvitado: true,
  tipo: true,
  codigoNumerico: true,
  validoDesde: true,
  validoHasta: true,
  maxUsos: true,
  usosActuales: true,
  estado: true,
  createdAt: true,
} as const;

function aDto(r: Prisma.InvitacionAccesoGetPayload<{ select: typeof select }>): z.infer<typeof PaseDto> {
  return {
    id: r.id,
    unidadId: r.unidadId,
    nombreInvitado: r.nombreInvitado,
    tipo: r.tipo as z.infer<typeof PaseDto>['tipo'],
    codigo: r.codigoNumerico,
    validoDesde: r.validoDesde.toISOString(),
    validoHasta: r.validoHasta?.toISOString() ?? null,
    maxUsos: r.maxUsos,
    usosActuales: r.usosActuales,
    estado: r.estado as z.infer<typeof PaseDto>['estado'],
    createdAt: r.createdAt.toISOString(),
  };
}

async function cotoDeUnidad(tx: Prisma.TransactionClient, unidadId: string): Promise<string> {
  const u = await tx.unidad.findUnique({ where: { id: unidadId }, select: { cotoId: true } });
  if (!u) throw new AppError(404, 'unidad_no_encontrada', 'Unidad no encontrada');
  return u.cotoId;
}

/**
 * Pase de visita. El token (32 bytes, base64url) solo viaja al residente; en BD queda su SHA-256.
 * El código de 6 dígitos se reintenta si choca con otro activo del coto (índice único parcial).
 */
export async function crearPase(
  tx: Prisma.TransactionClient,
  unidadId: string,
  usuarioId: string,
  datos: z.infer<typeof CrearPase>,
  idempotencyKey?: string,
) {
  const cotoId = await cotoDeUnidad(tx, unidadId);
  const clave = idempotencyKey ? `pase:${usuarioId}:${idempotencyKey}` : undefined;
  const previo = () =>
    clave ? tx.invitacionAcceso.findUnique({ where: { claveIdempotencia: clave }, select }) : Promise.resolve(null);
  const ya = await previo();
  if (ya) return { creado: false, dato: { ...aDto(ya), token: null } };

  for (let intento = 0; intento < 5; intento++) {
    const token = crypto.randomBytes(32).toString('base64url');
    const codigo = datos.conCodigo ? String(crypto.randomInt(0, 1_000_000)).padStart(6, '0') : null;
    await tx.$executeRaw`SAVEPOINT sp_pase`;
    try {
      const fila = await tx.invitacionAcceso.create({
        data: {
          cotoId,
          unidadId,
          creadoPor: usuarioId,
          nombreInvitado: datos.nombreInvitado,
          tipo: datos.tipo,
          tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
          codigoNumerico: codigo,
          maxUsos: datos.maxUsos,
          ...(datos.validoDesde ? { validoDesde: new Date(datos.validoDesde) } : {}),
          ...(datos.validoHasta ? { validoHasta: new Date(datos.validoHasta) } : {}),
          ...(clave ? { claveIdempotencia: clave } : {}),
        },
        select,
      });
      await tx.$executeRaw`RELEASE SAVEPOINT sp_pase`;
      return { creado: true, dato: { ...aDto(fila), token } };
    } catch (err) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_pase`;
      if (!esErrorPrisma(err, 'P2002')) throw err;
      const existente = await previo(); // carrera con el mismo Idempotency-Key
      if (existente) return { creado: false, dato: { ...aDto(existente), token: null } };
      if (!codigo) throw err;
    }
  }
  throw new AppError(409, 'codigo_no_disponible', 'No se pudo generar un código libre; intenta de nuevo');
}

/**
 * Pases de la unidad: solo su gente y la administración. La RLS también deja ver los pases a la caseta,
 * pero ella nunca recibe apellidos completos ni códigos (plan §9 5.1): usa `/caseta/esperados`.
 */
export async function listarPases(
  tx: Prisma.TransactionClient,
  unidadId: string,
  q: { estado?: string | undefined; limite: number; cursor?: string | undefined },
) {
  const cotoId = await cotoDeUnidad(tx, unidadId);
  const [perm] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT (${unidadId}::uuid = ANY (app.unidades_mias()) OR ${cotoId}::uuid = ANY (app.cotos_admin())) AS ok`;
  if (!perm?.ok) throw new AppError(403, 'sin_permiso', 'Solo la unidad o la administración ven sus pases');
  const filas = await tx.invitacionAcceso.findMany({
    where: { unidadId, ...(q.estado ? { estado: q.estado } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: q.limite + 1,
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    select,
  });
  const siguiente = filas.length > q.limite ? filas.pop()?.id : undefined;
  return { datos: filas.map(aDto), ...(siguiente ? { siguiente } : {}) };
}

export async function revocarPase(tx: Prisma.TransactionClient, id: string) {
  const p = await tx.invitacionAcceso.findUnique({ where: { id }, select: { estado: true } });
  if (!p) throw new AppError(404, 'pase_no_encontrado', 'Pase no encontrado');
  if (p.estado !== 'activo') throw new AppError(409, 'estado_invalido', 'Solo se revoca un pase activo');
  return aDto(
    await actualizarConRls(() => tx.invitacionAcceso.update({ where: { id }, data: { estado: 'revocado' }, select })),
  );
}

/**
 * `app.validar_acceso` (DEFINER) valida, consume el pase y deja el registro; la caseta no ve más que esto.
 * Con Idempotency-Key, un reintento devuelve el mismo resultado sin consumir otro uso.
 */
export async function validar(
  tx: Prisma.TransactionClient,
  cotoId: string,
  d: z.infer<typeof ValidarAcceso>,
  idempotencyKey?: string,
): Promise<z.infer<typeof ResultadoValidacion>> {
  const [r] = await tx.$queryRaw<z.infer<typeof ResultadoValidacion>[]>`
    SELECT autorizado, motivo, invitado, unidad
      FROM app.validar_acceso(${cotoId}::uuid, ${d.tokenHash ?? null}, ${d.codigo ?? null}, ${idempotencyKey ?? null})`;
  if (!r) throw new AppError(422, 'validacion_fallida', 'No se pudo validar el acceso');
  return r;
}

/** Entrada o salida manual de caseta. RLS: guardia del coto y a su nombre. */
export async function registrarManual(
  tx: Prisma.TransactionClient,
  cotoId: string,
  usuarioId: string,
  d: z.infer<typeof RegistroManual>,
  tipoMovimiento: 'entrada' | 'salida',
  idempotencyKey?: string,
  ahora = Date.now(),
) {
  const fechaHora = new Date(d.fechaHora);
  if (Math.abs(ahora - fechaHora.getTime()) > 5 * 60_000) {
    throw new AppError(422, 'hora_invalida', 'La hora del registro debe ser la actual (±5 minutos)');
  }
  const selectRegistro = { id: true, tipoMovimiento: true, fechaHora: true } as const;
  const res = await conIdempotencia(
    tx,
    idempotencyKey,
    () =>
      tx.registroAcceso.create({
        data: {
          cotoId,
          guardiaId: usuarioId,
          tipoPersona: d.tipoPersona,
          metodo: 'manual',
          tipoMovimiento,
          autorizado: true,
          fechaHora,
          ...(d.nombre ? { nombre: d.nombre } : {}),
          ...(d.placa ? { placa: d.placa } : {}),
          ...(d.unidadId ? { unidadDestino: d.unidadId } : {}),
          ...(idempotencyKey ? { eventoId: idempotencyKey } : {}),
        },
        select: selectRegistro,
      }),
    () =>
      idempotencyKey
        ? tx.registroAcceso.findUnique({
            where: { guardiaId_eventoId_fechaHora: { guardiaId: usuarioId, eventoId: idempotencyKey, fechaHora } },
            select: selectRegistro,
          })
        : Promise.resolve(null),
  );
  return {
    creado: res.creado,
    dato: {
      id: res.dato.id,
      tipoMovimiento: res.dato.tipoMovimiento as 'entrada' | 'salida',
      fechaHora: res.dato.fechaHora.toISOString(),
    },
  };
}

/** Visitas esperadas del día (zona del coto): solo nombre de pila y número de unidad. Solo caseta. */
export async function esperados(
  tx: Prisma.TransactionClient,
  cotoId: string,
  fecha: string,
): Promise<{ datos: z.infer<typeof Esperado>[] }> {
  const [perm] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT (${cotoId}::uuid = ANY (app.cotos_guardia())) AS ok`;
  if (!perm?.ok) throw new AppError(403, 'sin_permiso', 'Solo la caseta consulta las visitas esperadas');
  const filas = await tx.$queryRaw<
    { nombre: string; unidad: string; tipo: string; valido_desde: Date; valido_hasta: Date | null }[]
  >`
    SELECT split_part(i.nombre_invitado, ' ', 1) AS nombre, u.numero::text AS unidad, i.tipo,
           i.valido_desde, i.valido_hasta
      FROM invitaciones_acceso i
      JOIN unidades u ON u.id = i.unidad_id
      JOIN cotos c ON c.id = i.coto_id
     WHERE i.coto_id = ${cotoId}::uuid AND i.estado = 'activo'
       AND i.valido_desde < ((${fecha}::date + 1)::timestamp AT TIME ZONE c.zona_horaria)
       AND (i.valido_hasta IS NULL OR i.valido_hasta > (${fecha}::date::timestamp AT TIME ZONE c.zona_horaria))
     ORDER BY i.valido_desde
     LIMIT 500`;
  return {
    datos: filas.map((f) => ({
      nombre: f.nombre,
      unidad: f.unidad,
      tipo: f.tipo as z.infer<typeof Esperado>['tipo'],
      validoDesde: f.valido_desde.toISOString(),
      validoHasta: f.valido_hasta?.toISOString() ?? null,
    })),
  };
}
