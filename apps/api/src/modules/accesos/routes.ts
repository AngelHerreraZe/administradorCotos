import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { IdempotencyHeader, respuestasError } from '../../lib/openapi.ts';
import { conTenant } from '../../lib/tenant.ts';
import type { AppEnv, Deps } from '../../types.ts';
import {
  CotoParam,
  CrearPase,
  Esperado,
  EsperadosQuery,
  ListarPasesQuery,
  PaseCreado,
  PaseDto,
  PaseParam,
  RegistroDto,
  RegistroManual,
  ResultadoValidacion,
  UnidadParam,
  ValidarAcceso,
} from './schemas.ts';
import * as servicio from './service.ts';

const crearPase = createRoute({
  method: 'post',
  path: '/unidades/{unidadId}/pases',
  tags: ['accesos'],
  summary: 'Crear pase de visita (residente de la unidad o administración)',
  description: 'El QR se genera en el cliente con `token`; el servidor solo guarda su SHA-256.',
  security: [{ bearer: [] }],
  request: {
    params: UnidadParam,
    headers: IdempotencyHeader,
    body: { required: true, content: { 'application/json': { schema: CrearPase } } },
  },
  responses: {
    201: { description: 'Creado', content: { 'application/json': { schema: PaseCreado } } },
    200: {
      description: 'Ya existía (idempotente; sin token)',
      content: { 'application/json': { schema: PaseCreado } },
    },
    ...respuestasError(401, 403, 404, 409, 422),
  },
});

const listarPases = createRoute({
  method: 'get',
  path: '/unidades/{unidadId}/pases',
  tags: ['accesos'],
  summary: 'Pases de la unidad (su gente o administración; sin token). La caseta usa /caseta/esperados',
  security: [{ bearer: [] }],
  request: { params: UnidadParam, query: ListarPasesQuery },
  responses: {
    200: {
      description: 'Página',
      content: {
        'application/json': { schema: z.object({ datos: z.array(PaseDto), siguiente: z.uuid().optional() }) },
      },
    },
    ...respuestasError(401, 403, 404, 422),
  },
});

const revocar = createRoute({
  method: 'post',
  path: '/pases/{id}/revocar',
  tags: ['accesos'],
  summary: 'Revocar un pase activo (su unidad o administración)',
  security: [{ bearer: [] }],
  request: { params: PaseParam },
  responses: {
    200: { description: 'Revocado', content: { 'application/json': { schema: PaseDto } } },
    ...respuestasError(401, 403, 404, 409),
  },
});

const validar = createRoute({
  method: 'post',
  path: '/cotos/{cotoId}/caseta/validar',
  tags: ['caseta'],
  summary: 'Validar QR (hash) o código y registrar la entrada (guardia)',
  security: [{ bearer: [] }],
  request: {
    params: CotoParam,
    headers: IdempotencyHeader,
    body: { required: true, content: { 'application/json': { schema: ValidarAcceso } } },
  },
  responses: {
    200: { description: 'Resultado', content: { 'application/json': { schema: ResultadoValidacion } } },
    ...respuestasError(401, 403, 422),
  },
});

const registro = (tipo: 'entrada' | 'salida', path: string, summary: string) =>
  createRoute({
    method: 'post',
    path,
    tags: ['caseta'],
    summary,
    security: [{ bearer: [] }],
    request: {
      params: CotoParam,
      headers: IdempotencyHeader,
      body: { required: true, content: { 'application/json': { schema: RegistroManual } } },
    },
    responses: {
      201: { description: `${tipo} registrada`, content: { 'application/json': { schema: RegistroDto } } },
      200: { description: 'Ya existía (idempotente)', content: { 'application/json': { schema: RegistroDto } } },
      ...respuestasError(401, 403, 422),
    },
  });

const entrada = registro('entrada', '/cotos/{cotoId}/caseta/registros', 'Entrada manual (guardia)');
const salida = registro('salida', '/cotos/{cotoId}/caseta/salida', 'Salida (guardia)');

const esperados = createRoute({
  method: 'get',
  path: '/cotos/{cotoId}/caseta/esperados',
  tags: ['caseta'],
  summary: 'Visitas esperadas del día (solo nombre de pila y número de unidad)',
  security: [{ bearer: [] }],
  request: { params: CotoParam, query: EsperadosQuery },
  responses: {
    200: {
      description: 'Visitas',
      content: { 'application/json': { schema: z.object({ datos: z.array(Esperado) }) } },
    },
    ...respuestasError(401, 403, 422),
  },
});

export function accesosRoutes(deps: Pick<Deps, 'prisma'>) {
  const app = new OpenAPIHono<AppEnv>()
    .openapi(crearPase, async (c) => {
      const { unidadId } = c.req.valid('param');
      const clave = c.req.valid('header')['idempotency-key']?.toLowerCase();
      const { usuarioId } = c.get('auth');
      const res = await conTenant(c, deps, undefined, (tx) =>
        servicio.crearPase(tx, unidadId, usuarioId, c.req.valid('json'), clave),
      );
      return res.creado ? c.json(res.dato, 201) : c.json(res.dato, 200);
    })
    .openapi(listarPases, async (c) => {
      const { unidadId } = c.req.valid('param');
      return c.json(
        await conTenant(c, deps, undefined, (tx) => servicio.listarPases(tx, unidadId, c.req.valid('query'))),
        200,
      );
    })
    .openapi(revocar, async (c) => {
      const { id } = c.req.valid('param');
      return c.json(await conTenant(c, deps, undefined, (tx) => servicio.revocarPase(tx, id)), 200);
    })
    .openapi(validar, async (c) => {
      const { cotoId } = c.req.valid('param');
      const clave = c.req.valid('header')['idempotency-key']?.toLowerCase();
      return c.json(
        await conTenant(c, deps, cotoId, (tx) => servicio.validar(tx, cotoId, c.req.valid('json'), clave)),
        200,
      );
    })
    .openapi(esperados, async (c) => {
      const { cotoId } = c.req.valid('param');
      const { fecha } = c.req.valid('query');
      return c.json(await conTenant(c, deps, cotoId, (tx) => servicio.esperados(tx, cotoId, fecha)), 200);
    });
  for (const [ruta, tipo] of [
    [entrada, 'entrada'],
    [salida, 'salida'],
  ] as const) {
    app.openapi(ruta, async (c) => {
      const { cotoId } = c.req.valid('param');
      const clave = c.req.valid('header')['idempotency-key']?.toLowerCase();
      const { usuarioId } = c.get('auth');
      const res = await conTenant(c, deps, cotoId, (tx) =>
        servicio.registrarManual(tx, cotoId, usuarioId, c.req.valid('json'), tipo, clave),
      );
      return res.creado ? c.json(res.dato, 201) : c.json(res.dato, 200);
    });
  }
  return app;
}
