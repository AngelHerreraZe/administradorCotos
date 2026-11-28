import { z } from '@hono/zod-openapi';

export const CotoParam = z.object({ cotoId: z.uuid() });
export const DispositivoParam = z.object({ id: z.uuid() });

export const TipoDispositivo = z.enum(['lector_qr', 'antena_rfid', 'camara_lpr', 'pluma_vehicular', 'hub']);

export const CrearDispositivo = z
  .object({
    nombre: z.string().trim().min(1).max(100),
    tipo: TipoDispositivo,
    macAddress: z
      .string()
      .regex(/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/)
      .optional(),
  })
  .strict()
  .openapi('CrearDispositivo');

export const DispositivoDto = z
  .object({
    id: z.uuid(),
    cotoId: z.uuid(),
    nombre: z.string(),
    tipo: TipoDispositivo,
    macAddress: z.string().nullable(),
    estado: z.enum(['activo', 'revocado']),
    createdAt: z.string(),
  })
  .openapi('Dispositivo');

export const DispositivoCreado = DispositivoDto.extend({
  llave: z.string().nullable().openapi({
    description: 'Llave `ac_dev_…`. Solo se entrega al crear; en un reintento idempotente es null.',
  }),
}).openapi('DispositivoCreado');

export const ResultadoEventos = z
  .object({ recibidos: z.number().int(), nuevos: z.number().int() })
  .openapi('ResultadoEventosIot');

export const ListaFirmada = z
  .object({
    datos: z.string().openapi({ description: 'JSON exacto firmado (no re-serializar)' }),
    firma: z.string().openapi({ description: 'Ed25519 en base64 sobre los bytes de `datos`' }),
  })
  .openapi('ListaBlancaFirmada');
