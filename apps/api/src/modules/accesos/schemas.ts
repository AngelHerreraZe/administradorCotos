import { z } from '@hono/zod-openapi';

const SIETE_DIAS_MS = 7 * 86_400_000;
const Hash = z.string().regex(/^[0-9a-f]{64}$/, 'SHA-256 en hex');
const Fecha = z.iso.datetime({ offset: true });

export const UnidadParam = z.object({ unidadId: z.uuid() });
export const PaseParam = z.object({ id: z.uuid() });
export const CotoParam = z.object({ cotoId: z.uuid() });

export const TipoPase = z.enum(['unico', 'temporal', 'frecuente', 'evento', 'proveedor', 'paqueteria']);
const TipoPersona = z.enum(['residente', 'visitante', 'proveedor', 'paqueteria', 'emergencia', 'desconocido']);

export const CrearPase = z
  .object({
    nombreInvitado: z.string().trim().min(2).max(200),
    tipo: TipoPase.default('unico'),
    validoDesde: Fecha.optional(),
    validoHasta: Fecha.optional(),
    /** null = sin límite de usos. */
    maxUsos: z.number().int().min(1).max(1000).nullable().default(1),
    /** Código de 6 dígitos para quien no trae QR: solo en pases de hasta 7 días. */
    conCodigo: z.boolean().default(false),
  })
  .strict()
  .superRefine((d, ctx) => {
    const desde = d.validoDesde ? Date.parse(d.validoDesde) : Date.now();
    const hasta = d.validoHasta ? Date.parse(d.validoHasta) : null;
    if (hasta !== null && hasta <= desde) {
      ctx.addIssue({ code: 'custom', path: ['validoHasta'], message: 'Debe ser posterior al inicio' });
    }
    if (d.conCodigo && (hasta === null || hasta - desde > SIETE_DIAS_MS)) {
      ctx.addIssue({ code: 'custom', path: ['validoHasta'], message: 'Un pase con código dura máximo 7 días' });
    }
  })
  .openapi('CrearPase');

export const PaseDto = z
  .object({
    id: z.uuid(),
    unidadId: z.uuid(),
    nombreInvitado: z.string(),
    tipo: TipoPase,
    codigo: z.string().nullable(),
    validoDesde: z.string(),
    validoHasta: z.string().nullable(),
    maxUsos: z.number().int().nullable(),
    usosActuales: z.number().int(),
    estado: z.enum(['activo', 'usado', 'expirado', 'revocado']),
    createdAt: z.string(),
  })
  .openapi('Pase');

export const PaseCreado = PaseDto.extend({
  token: z.string().nullable().openapi({
    description: 'Token del QR (base64url). Solo se entrega al crear; en un reintento idempotente es null.',
  }),
}).openapi('PaseCreado');

export const ListarPasesQuery = z.object({
  estado: z.enum(['activo', 'usado', 'expirado', 'revocado']).optional(),
  limite: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});

export const ValidarAcceso = z
  .object({
    tokenHash: Hash.optional(),
    codigo: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
  })
  .strict()
  .refine((d) => Boolean(d.tokenHash) !== Boolean(d.codigo), { message: 'Envía el hash del QR o el código, no ambos' })
  .openapi('ValidarAcceso');

export const ResultadoValidacion = z
  .object({
    autorizado: z.boolean(),
    motivo: z.string(),
    invitado: z.string().nullable().openapi({ description: 'Solo nombre de pila' }),
    unidad: z.string().nullable(),
  })
  .openapi('ResultadoValidacion');

export const RegistroManual = z
  .object({
    tipoPersona: TipoPersona,
    nombre: z.string().trim().min(1).max(200).optional(),
    unidadId: z.uuid().optional(),
    placa: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9-]{1,15}$/)
      .optional(),
    /** Hora del movimiento (±5 min de ahora). Un reintento envía la misma hora y la misma Idempotency-Key. */
    fechaHora: Fecha,
  })
  .strict()
  .openapi('RegistroManual');

export const RegistroDto = z
  .object({ id: z.uuid(), tipoMovimiento: z.enum(['entrada', 'salida']), fechaHora: z.string() })
  .openapi('RegistroAcceso');

export const EsperadosQuery = z.object({ fecha: z.iso.date() });

export const Esperado = z
  .object({
    nombre: z.string().openapi({ description: 'Solo nombre de pila' }),
    unidad: z.string(),
    tipo: TipoPase,
    validoDesde: z.string(),
    validoHasta: z.string().nullable(),
  })
  .openapi('VisitaEsperada');
