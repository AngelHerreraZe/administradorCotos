import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { IdempotencyHeader, respuestasError } from '../../lib/openapi.ts';
import { conTenant } from '../../lib/tenant.ts';
import type { AppEnv, Deps } from '../../types.ts';
import {
  ActualizarAmenidad,
  AmenidadDto,
  AmenidadParam,
  CotoParam,
  CrearAmenidad,
  Ocupado,
  RangoQuery,
  ReservacionDto,
  ReservacionParam,
  Reservar,
} from './schemas.ts';
import * as servicio from './service.ts';

const crear = createRoute({
  method: 'post',
  path: '/cotos/{cotoId}/amenidades',
  tags: ['amenidades'],
  summary: 'Crear amenidad con sus reglas (administración)',
  security: [{ bearer: [] }],
  request: {
    params: CotoParam,
    headers: IdempotencyHeader,
    body: { required: true, content: { 'application/json': { schema: CrearAmenidad } } },
  },
  responses: {
    201: { description: 'Creada', content: { 'application/json': { schema: AmenidadDto } } },
    200: { description: 'Ya existía (idempotente)', content: { 'application/json': { schema: AmenidadDto } } },
    ...respuestasError(401, 403, 422),
  },
});

const listar = createRoute({
  method: 'get',
  path: '/cotos/{cotoId}/amenidades',
  tags: ['amenidades'],
  summary: 'Amenidades del coto y sus reglas (miembros)',
  security: [{ bearer: [] }],
  request: { params: CotoParam },
  responses: {
    200: {
      description: 'Amenidades',
      content: { 'application/json': { schema: z.object({ datos: z.array(AmenidadDto) }) } },
    },
    ...respuestasError(401, 403, 422),
  },
});

const actualizar = createRoute({
  method: 'patch',
  path: '/amenidades/{id}',
  tags: ['amenidades'],
  summary: 'Cambiar reglas o desactivar (administración)',
  security: [{ bearer: [] }],
  request: {
    params: AmenidadParam,
    body: { required: true, content: { 'application/json': { schema: ActualizarAmenidad } } },
  },
  responses: {
    200: { description: 'Actualizada', content: { 'application/json': { schema: AmenidadDto } } },
    ...respuestasError(401, 403, 404, 422),
  },
});

const reservar = createRoute({
  method: 'post',
  path: '/amenidades/{id}/reservaciones',
  tags: ['amenidades'],
  summary: 'Reservar (residente de la unidad o administración)',
  description: 'Reglas en SQL: horario, bloque, máximo al mes y estar al corriente (422/409). Choques: 409.',
  security: [{ bearer: [] }],
  request: {
    params: AmenidadParam,
    headers: IdempotencyHeader,
    body: { required: true, content: { 'application/json': { schema: Reservar } } },
  },
  responses: {
    201: { description: 'Reservada', content: { 'application/json': { schema: ReservacionDto } } },
    200: { description: 'Ya existía (idempotente)', content: { 'application/json': { schema: ReservacionDto } } },
    ...respuestasError(401, 403, 404, 409, 422),
  },
});

const ocupacion = createRoute({
  method: 'get',
  path: '/amenidades/{id}/ocupacion',
  tags: ['amenidades'],
  summary: 'Horarios ocupados, sin nombres ni unidades (miembros)',
  security: [{ bearer: [] }],
  request: { params: AmenidadParam, query: RangoQuery },
  responses: {
    200: {
      description: 'Ocupación',
      content: { 'application/json': { schema: z.object({ datos: z.array(Ocupado) }) } },
    },
    ...respuestasError(401, 404, 422),
  },
});

const reservaciones = createRoute({
  method: 'get',
  path: '/amenidades/{id}/reservaciones',
  tags: ['amenidades'],
  summary: 'Reservaciones visibles (las de mis unidades; staff: todas)',
  security: [{ bearer: [] }],
  request: { params: AmenidadParam, query: RangoQuery },
  responses: {
    200: {
      description: 'Reservaciones',
      content: { 'application/json': { schema: z.object({ datos: z.array(ReservacionDto) }) } },
    },
    ...respuestasError(401, 404, 422),
  },
});

const cancelar = createRoute({
  method: 'post',
  path: '/reservaciones/{id}/cancelar',
  tags: ['amenidades'],
  summary: 'Cancelar (su unidad o administración)',
  security: [{ bearer: [] }],
  request: { params: ReservacionParam },
  responses: {
    200: { description: 'Cancelada', content: { 'application/json': { schema: ReservacionDto } } },
    ...respuestasError(401, 403, 404, 409),
  },
});

export function amenidadesRoutes(deps: Pick<Deps, 'prisma'>) {
  return new OpenAPIHono<AppEnv>()
    .openapi(crear, async (c) => {
      const { cotoId } = c.req.valid('param');
      const clave = c.req.valid('header')['idempotency-key']?.toLowerCase();
      const { usuarioId } = c.get('auth');
      const res = await conTenant(c, deps, cotoId, (tx) =>
        servicio.crear(tx, cotoId, usuarioId, c.req.valid('json'), clave),
      );
      return res.creado ? c.json(res.dato, 201) : c.json(res.dato, 200);
    })
    .openapi(listar, async (c) => {
      const { cotoId } = c.req.valid('param');
      return c.json(await conTenant(c, deps, cotoId, (tx) => servicio.listar(tx, cotoId)), 200);
    })
    .openapi(actualizar, async (c) => {
      const { id } = c.req.valid('param');
      return c.json(await conTenant(c, deps, undefined, (tx) => servicio.actualizar(tx, id, c.req.valid('json'))), 200);
    })
    .openapi(reservar, async (c) => {
      const { id } = c.req.valid('param');
      const clave = c.req.valid('header')['idempotency-key']?.toLowerCase();
      const { usuarioId } = c.get('auth');
      const res = await conTenant(c, deps, undefined, (tx) =>
        servicio.reservar(tx, id, usuarioId, c.req.valid('json'), clave),
      );
      return res.creado ? c.json(res.dato, 201) : c.json(res.dato, 200);
    })
    .openapi(ocupacion, async (c) => {
      const { id } = c.req.valid('param');
      const { desde, hasta } = c.req.valid('query');
      return c.json(await conTenant(c, deps, undefined, (tx) => servicio.ocupacion(tx, id, desde, hasta)), 200);
    })
    .openapi(reservaciones, async (c) => {
      const { id } = c.req.valid('param');
      const { desde, hasta } = c.req.valid('query');
      return c.json(
        await conTenant(c, deps, undefined, (tx) => servicio.listarReservaciones(tx, id, desde, hasta)),
        200,
      );
    })
    .openapi(cancelar, async (c) => {
      const { id } = c.req.valid('param');
      return c.json(await conTenant(c, deps, undefined, (tx) => servicio.cancelar(tx, id)), 200);
    });
}
