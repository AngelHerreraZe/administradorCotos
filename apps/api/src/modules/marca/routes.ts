import { AppError } from '@admcotos/shared';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import { respuestasError } from '../../lib/openapi.ts';
import { validacion } from '../../middleware/errors.ts';
import type { AppEnv, Deps } from '../../types.ts';
import { MarcaDto, MarcaQuery } from './schemas.ts';

const marca = createRoute({
  method: 'get',
  path: '/marca',
  tags: ['marca'],
  summary: 'Marca blanca por host (público, antes del login)',
  description:
    'Subdominio del despacho o dominio propio **verificado**. Sale de la caché que mantiene el worker (`app.marca`).',
  request: { query: MarcaQuery },
  responses: {
    200: { description: 'Marca', content: { 'application/json': { schema: MarcaDto } } },
    ...respuestasError(404, 422),
  },
});

/** Pública y cacheable 5 min; sin servicio porque nunca toca la BD (la API no consulta sin tenant). */
export function marcaRoutes(deps: Pick<Deps, 'cacheMarca'>) {
  return new OpenAPIHono<AppEnv>({ defaultHook: validacion }).openapi(marca, async (c) => {
    if (!deps.cacheMarca) throw new AppError(503, 'servicio_no_configurado', 'Marca no disponible');
    const json = await deps.cacheMarca.marca(c.req.valid('query').host).catch(() => {
      throw new AppError(503, 'servicio_no_disponible', 'Marca no disponible temporalmente');
    });
    if (!json) throw new AppError(404, 'marca_no_encontrada', 'No hay un despacho en este dominio');
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(MarcaDto.parse(JSON.parse(json)), 200);
  });
}
