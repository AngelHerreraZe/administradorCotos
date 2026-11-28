import { LoteEventos } from '@admcotos/iot';
import { AppError } from '@admcotos/shared';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { hashLlave } from '../../lib/llaves.ts';
import { IdempotencyHeader, respuestasError } from '../../lib/openapi.ts';
import { conTenant } from '../../lib/tenant.ts';
import { validacion } from '../../middleware/errors.ts';
import { manejarFallo } from '../../middleware/rate-limit.ts';
import type { AppEnv, Deps } from '../../types.ts';
import {
  CotoParam,
  CrearDispositivo,
  DispositivoCreado,
  DispositivoDto,
  DispositivoParam,
  ListaFirmada,
  ResultadoEventos,
} from './schemas.ts';
import * as servicio from './service.ts';

const crear = createRoute({
  method: 'post',
  path: '/cotos/{cotoId}/dispositivos',
  tags: ['iot'],
  summary: 'Dar de alta un dispositivo (administración); la llave se muestra una sola vez',
  security: [{ bearer: [] }],
  request: {
    params: CotoParam,
    headers: IdempotencyHeader,
    body: { required: true, content: { 'application/json': { schema: CrearDispositivo } } },
  },
  responses: {
    201: { description: 'Creado', content: { 'application/json': { schema: DispositivoCreado } } },
    200: {
      description: 'Ya existía (idempotente; sin llave)',
      content: { 'application/json': { schema: DispositivoCreado } },
    },
    ...respuestasError(401, 403, 422),
  },
});

const listar = createRoute({
  method: 'get',
  path: '/cotos/{cotoId}/dispositivos',
  tags: ['iot'],
  summary: 'Dispositivos del coto (caseta y administración)',
  security: [{ bearer: [] }],
  request: { params: CotoParam },
  responses: {
    200: {
      description: 'Dispositivos',
      content: { 'application/json': { schema: z.object({ datos: z.array(DispositivoDto) }) } },
    },
    ...respuestasError(401, 403, 422),
  },
});

const revocar = createRoute({
  method: 'post',
  path: '/dispositivos/{id}/revocar',
  tags: ['iot'],
  summary: 'Revocar un dispositivo (administración): su llave deja de servir al instante',
  security: [{ bearer: [] }],
  request: { params: DispositivoParam },
  responses: {
    200: { description: 'Revocado', content: { 'application/json': { schema: DispositivoDto } } },
    ...respuestasError(401, 403, 404, 409),
  },
});

export function dispositivosRoutes(deps: Pick<Deps, 'prisma'>) {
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
    .openapi(revocar, async (c) => {
      const { id } = c.req.valid('param');
      return c.json(await conTenant(c, deps, undefined, (tx) => servicio.revocar(tx, id)), 200);
    });
}

// ─── Rutas del hub (llave `ac_dev_`, sin JWT) ───

const seguridadDispositivo = [{ dispositivo: [] }];

const eventos = createRoute({
  method: 'post',
  path: '/iot/eventos',
  tags: ['iot'],
  summary: 'Lote de eventos del dispositivo (también el lote offline); idempotente por `eventoId`',
  security: seguridadDispositivo,
  request: { body: { required: true, content: { 'application/json': { schema: LoteEventos } } } },
  responses: {
    200: { description: 'Registrado', content: { 'application/json': { schema: ResultadoEventos } } },
    ...respuestasError(401, 422, 429),
  },
});

const lista = createRoute({
  method: 'get',
  path: '/iot/lista-blanca',
  tags: ['iot'],
  summary: 'Lista blanca firmada (Ed25519, vigencia 24 h) para validar offline',
  security: seguridadDispositivo,
  responses: {
    200: { description: 'Lista firmada', content: { 'application/json': { schema: ListaFirmada } } },
    ...respuestasError(401, 429),
  },
});

/** Llave del dispositivo → (dispositivo, coto) y límite de tasa por dispositivo (120/min). */
async function autenticarDispositivo(c: Context<AppEnv>, deps: Pick<Deps, 'prisma' | 'limitador'>) {
  const h = c.req.header('Authorization');
  const llave = h?.startsWith('Bearer ac_dev_') ? h.slice(7) : null;
  const hash = llave ? hashLlave(llave) : null;
  const disp = hash ? await servicio.dispositivoPorLlave(deps.prisma, hash) : null;
  if (!hash || !disp) throw new AppError(401, 'llave_invalida', 'Llave de dispositivo inválida o revocada');
  try {
    await deps.limitador.consumir(disp.dispositivo_id, 120, 60, 'rl:iot');
  } catch (err) {
    manejarFallo(c, err, true);
  }
  return { hash, disp };
}

export function iotRoutes(deps: Pick<Deps, 'prisma' | 'limitador' | 'env'>) {
  return new OpenAPIHono<AppEnv>({ defaultHook: validacion })
    .openapi(eventos, async (c) => {
      const { hash } = await autenticarDispositivo(c, deps);
      return c.json(await servicio.registrarEventos(deps.prisma, hash, c.req.valid('json').eventos), 200);
    })
    .openapi(lista, async (c) => {
      const { hash, disp } = await autenticarDispositivo(c, deps);
      const llavePrivada = deps.env.IOT_LISTA_PRIVATE_KEY;
      if (!llavePrivada) {
        throw new AppError(503, 'servicio_no_configurado', 'La firma de listas blancas no está configurada');
      }
      return c.json(await servicio.listaBlanca(deps.prisma, hash, disp, llavePrivada), 200);
    });
}
