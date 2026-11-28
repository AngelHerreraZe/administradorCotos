import { z } from '@hono/zod-openapi';

const Hora = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Usa HH:MM');

export const CotoParam = z.object({ cotoId: z.uuid() });
export const AmenidadParam = z.object({ id: z.uuid() });
export const ReservacionParam = z.object({ id: z.uuid() });

const Reglas = {
  horaApertura: Hora,
  horaCierre: Hora,
  duracionBloqueMin: z.number().int().min(15).max(720),
  /** null = sin límite. */
  maxReservasMes: z.number().int().min(1).max(100).nullable(),
  requiereAlCorriente: z.boolean(),
};

export const CrearAmenidad = z
  .object({
    nombre: z.string().trim().min(1).max(100),
    tipo: z.string().trim().max(30).optional(),
    capacidadMax: z.number().int().min(1).max(10_000).optional(),
    horaApertura: Reglas.horaApertura.default('08:00'),
    horaCierre: Reglas.horaCierre.default('22:00'),
    duracionBloqueMin: Reglas.duracionBloqueMin.default(60),
    maxReservasMes: Reglas.maxReservasMes.default(null),
    requiereAlCorriente: Reglas.requiereAlCorriente.default(true),
  })
  .strict()
  .refine((d) => d.horaCierre > d.horaApertura, {
    message: 'El cierre debe ser después de la apertura',
    path: ['horaCierre'],
  })
  .openapi('CrearAmenidad');

export const ActualizarAmenidad = z
  .object({
    nombre: z.string().trim().min(1).max(100).optional(),
    activo: z.boolean().optional(),
    horaApertura: Reglas.horaApertura.optional(),
    horaCierre: Reglas.horaCierre.optional(),
    duracionBloqueMin: Reglas.duracionBloqueMin.optional(),
    maxReservasMes: Reglas.maxReservasMes.optional(),
    requiereAlCorriente: Reglas.requiereAlCorriente.optional(),
  })
  .strict()
  .refine((d) => Object.keys(d).length > 0, { message: 'Nada que actualizar' })
  .openapi('ActualizarAmenidad');

export const AmenidadDto = z
  .object({
    id: z.uuid(),
    cotoId: z.uuid(),
    nombre: z.string(),
    tipo: z.string().nullable(),
    capacidadMax: z.number().int().nullable(),
    activo: z.boolean(),
    horaApertura: z.string(),
    horaCierre: z.string(),
    duracionBloqueMin: z.number().int(),
    maxReservasMes: z.number().int().nullable(),
    requiereAlCorriente: z.boolean(),
  })
  .openapi('Amenidad');

export const Reservar = z
  .object({
    unidadId: z.uuid(),
    fecha: z.iso.date(),
    horaInicio: Hora,
    bloques: z.number().int().min(1).max(12).default(1),
  })
  .strict()
  .openapi('Reservar');

export const ReservacionDto = z
  .object({
    id: z.uuid(),
    amenidadId: z.uuid(),
    unidadId: z.uuid(),
    fecha: z.string(),
    horaInicio: z.string(),
    horaFin: z.string(),
    estado: z.enum(['pendiente', 'confirmada', 'cancelada', 'completada', 'no_show']),
  })
  .openapi('Reservacion');

export const RangoQuery = z
  .object({ desde: z.iso.date(), hasta: z.iso.date() })
  .refine((q) => q.hasta >= q.desde, { message: 'El rango está invertido', path: ['hasta'] });

export const Ocupado = z
  .object({ fecha: z.string(), horaInicio: z.string(), horaFin: z.string() })
  .openapi('HorarioOcupado');
