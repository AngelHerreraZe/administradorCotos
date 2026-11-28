import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { IdempotencyHeader, respuestasError } from '../../lib/openapi.ts';
import { conTenant } from '../../lib/tenant.ts';
import type { AppEnv, Deps } from '../../types.ts';
import { CrearLlave, LlaveCreada, LlaveDto, LlaveParam, OrgParam } from './schemas.ts';
import * as servicio from './service.ts';

const crear = createRoute({
  method: 'post',
  path: '/orgs/{orgId}/llaves-partner',
  tags: ['partners'],
  summary: 'Crear llave de API de partner (dueño del despacho); se muestra una sola vez',
  security: [{ bearer: [] }],
  request: {
    params: OrgParam,
    headers: IdempotencyHeader,
    body: { required: true, content: { 'application/json': { schema: CrearLlave } } },
  },
  responses: {
    201: { description: 'Creada', content: { 'application/json': { schema: LlaveCreada } } },
    200: {
      description: 'Ya existía (idempotente; sin llave)',
      content: { 'application/json': { schema: LlaveCreada } },
    },
    ...respuestasError(401, 403, 422),
  },
});

const listar = createRoute({
  method: 'get',
  path: '/orgs/{orgId}/llaves-partner',
  tags: ['partners'],
  summary: 'Llaves del despacho (dueño); nunca el secreto',
  security: [{ bearer: [] }],
  request: { params: OrgParam },
  responses: {
    200: { description: 'Llaves', content: { 'application/json': { schema: z.object({ datos: z.array(LlaveDto) }) } } },
    ...respuestasError(401, 403, 422),
  },
});

const revocar = createRoute({
  method: 'post',
  path: '/llaves-partner/{id}/revocar',
  tags: ['partners'],
  summary: 'Revocar una llave (dueño): deja de servir al instante',
  security: [{ bearer: [] }],
  request: { params: LlaveParam },
  responses: { 204: { description: 'Revocada' }, ...respuestasError(401, 404, 422) },
});

export function partnersRoutes(deps: Pick<Deps, 'prisma'>) {
  return new OpenAPIHono<AppEnv>()
    .openapi(crear, async (c) => {
      const { orgId } = c.req.valid('param');
      const clave = c.req.valid('header')['idempotency-key']?.toLowerCase();
      const { usuarioId } = c.get('auth');
      const res = await conTenant(c, deps, undefined, (tx) =>
        servicio.crear(tx, orgId, usuarioId, c.req.valid('json'), clave),
      );
      return res.creada ? c.json(res.dato, 201) : c.json(res.dato, 200);
    })
    .openapi(listar, async (c) => {
      const { orgId } = c.req.valid('param');
      return c.json(await conTenant(c, deps, undefined, (tx) => servicio.listar(tx, orgId)), 200);
    })
    .openapi(revocar, async (c) => {
      const { id } = c.req.valid('param');
      await conTenant(c, deps, undefined, (tx) => servicio.revocar(tx, id));
      return c.body(null, 204);
    });
}
