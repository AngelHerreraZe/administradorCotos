import type { Prisma } from '@admcotos/db';
import { AppError } from '@admcotos/shared';
import type { z } from '@hono/zod-openapi';
import { actualizarConRls, conIdempotencia, exigirMiembro } from '../../lib/prisma.ts';
import type { ActualizarAmenidad, AmenidadDto, CrearAmenidad, ReservacionDto, Reservar } from './schemas.ts';

// Prisma representa `time` como Date del 1970-01-01 UTC.
const aTime = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
const deTime = (d: Date) => d.toISOString().slice(11, 16);

const select = {
  id: true,
  cotoId: true,
  nombre: true,
  tipo: true,
  capacidadMax: true,
  activo: true,
  horaApertura: true,
  horaCierre: true,
  duracionBloqueMin: true,
  maxReservasMes: true,
  requiereAlCorriente: true,
} as const;

function aDto(r: Prisma.AmenidadGetPayload<{ select: typeof select }>): z.infer<typeof AmenidadDto> {
  return { ...r, horaApertura: deTime(r.horaApertura), horaCierre: deTime(r.horaCierre) };
}

const selectRes = {
  id: true,
  amenidadId: true,
  unidadId: true,
  fecha: true,
  horaInicio: true,
  horaFin: true,
  estado: true,
} as const;

function resDto(r: Prisma.ReservacionGetPayload<{ select: typeof selectRes }>): z.infer<typeof ReservacionDto> {
  return {
    ...r,
    fecha: r.fecha.toISOString().slice(0, 10),
    horaInicio: deTime(r.horaInicio),
    horaFin: deTime(r.horaFin),
    estado: r.estado as z.infer<typeof ReservacionDto>['estado'],
  };
}

const reglas = (d: Partial<z.infer<typeof ActualizarAmenidad>>) => ({
  ...(d.horaApertura ? { horaApertura: aTime(d.horaApertura) } : {}),
  ...(d.horaCierre ? { horaCierre: aTime(d.horaCierre) } : {}),
  ...(d.duracionBloqueMin !== undefined ? { duracionBloqueMin: d.duracionBloqueMin } : {}),
  ...(d.maxReservasMes !== undefined ? { maxReservasMes: d.maxReservasMes } : {}),
  ...(d.requiereAlCorriente !== undefined ? { requiereAlCorriente: d.requiereAlCorriente } : {}),
});

/** RLS: solo administración. */
export async function crear(
  tx: Prisma.TransactionClient,
  cotoId: string,
  usuarioId: string,
  d: z.infer<typeof CrearAmenidad>,
  idempotencyKey?: string,
) {
  const clave = idempotencyKey ? `amen:${usuarioId}:${idempotencyKey}` : undefined;
  const res = await conIdempotencia(
    tx,
    clave,
    () =>
      tx.amenidad.create({
        data: {
          cotoId,
          nombre: d.nombre,
          ...(d.tipo ? { tipo: d.tipo } : {}),
          ...(d.capacidadMax ? { capacidadMax: d.capacidadMax } : {}),
          ...reglas(d),
          ...(clave ? { claveIdempotencia: clave } : {}),
        },
        select,
      }),
    () => (clave ? tx.amenidad.findUnique({ where: { claveIdempotencia: clave }, select }) : Promise.resolve(null)),
  );
  return { creado: res.creado, dato: aDto(res.dato) };
}

export async function listar(tx: Prisma.TransactionClient, cotoId: string) {
  await exigirMiembro(tx, cotoId);
  const filas = await tx.amenidad.findMany({ where: { cotoId }, orderBy: { nombre: 'asc' }, select });
  return { datos: filas.map(aDto) };
}

async function visible(tx: Prisma.TransactionClient, id: string) {
  const a = await tx.amenidad.findUnique({ where: { id }, select: { id: true } });
  if (!a) throw new AppError(404, 'amenidad_no_encontrada', 'Amenidad no encontrada');
}

export async function actualizar(tx: Prisma.TransactionClient, id: string, d: z.infer<typeof ActualizarAmenidad>) {
  await visible(tx, id);
  const fila = await actualizarConRls(() =>
    tx.amenidad.update({
      where: { id },
      data: {
        ...(d.nombre ? { nombre: d.nombre } : {}),
        ...(d.activo !== undefined ? { activo: d.activo } : {}),
        ...reglas(d),
      },
      select,
    }),
  );
  return aDto(fila);
}

/**
 * Reglas en SQL (`app.reservar_amenidad`, UA422/UA409) y choque por la restricción de exclusión.
 * Un reintento con la misma Idempotency-Key devuelve la reservación existente.
 */
export async function reservar(
  tx: Prisma.TransactionClient,
  amenidadId: string,
  usuarioId: string,
  d: z.infer<typeof Reservar>,
  idempotencyKey?: string,
) {
  const clave = idempotencyKey ? `res:${usuarioId}:${idempotencyKey}` : null;
  const previa = clave
    ? await tx.reservacion.findUnique({ where: { claveIdempotencia: clave }, select: selectRes })
    : null;
  if (previa) return { creado: false, dato: resDto(previa) };
  const [r] = await tx.$queryRaw<{ id: string }[]>`
    SELECT app.reservar_amenidad(${amenidadId}::uuid, ${d.unidadId}::uuid, ${d.fecha}::date,
                                 ${d.horaInicio}::time, ${d.bloques}::int, ${clave}) AS id`;
  const fila = r ? await tx.reservacion.findUnique({ where: { id: r.id }, select: selectRes }) : null;
  if (!fila) throw new AppError(422, 'reservacion_fallida', 'No se pudo registrar la reservación');
  return { creado: true, dato: resDto(fila) };
}

/** Horarios ocupados sin decir quién (app.ocupacion_amenidad, máximo 62 días). */
export async function ocupacion(tx: Prisma.TransactionClient, id: string, desde: string, hasta: string) {
  await visible(tx, id);
  const filas = await tx.$queryRaw<{ fecha: Date; hora_inicio: Date; hora_fin: Date }[]>`
    SELECT fecha, hora_inicio, hora_fin FROM app.ocupacion_amenidad(${id}::uuid, ${desde}::date, ${hasta}::date)`;
  return {
    datos: filas.map((f) => ({
      fecha: f.fecha.toISOString().slice(0, 10),
      horaInicio: deTime(f.hora_inicio),
      horaFin: deTime(f.hora_fin),
    })),
  };
}

/** RLS: el residente ve las de sus unidades; el staff, todas. */
export async function listarReservaciones(tx: Prisma.TransactionClient, id: string, desde: string, hasta: string) {
  await visible(tx, id);
  const filas = await tx.reservacion.findMany({
    where: { amenidadId: id, fecha: { gte: new Date(desde), lte: new Date(hasta) } },
    orderBy: [{ fecha: 'asc' }, { horaInicio: 'asc' }],
    take: 500,
    select: selectRes,
  });
  return { datos: filas.map(resDto) };
}

export async function cancelar(tx: Prisma.TransactionClient, id: string) {
  const r = await tx.reservacion.findUnique({ where: { id }, select: { estado: true } });
  if (!r) throw new AppError(404, 'reservacion_no_encontrada', 'Reservación no encontrada');
  if (r.estado !== 'confirmada' && r.estado !== 'pendiente') {
    throw new AppError(409, 'estado_invalido', 'Solo se cancela una reservación pendiente o confirmada');
  }
  return resDto(
    await actualizarConRls(() =>
      tx.reservacion.update({ where: { id }, data: { estado: 'cancelada' }, select: selectRes }),
    ),
  );
}
