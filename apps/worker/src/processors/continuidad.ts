import type { PrismaClient } from '@admcotos/db';
import { Colas, type PayloadContinuidad, REDIS_MARCA } from '@admcotos/shared';
import { type ConnectionOptions, type Job, Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';

/** Cloudflare for SaaS (custom hostnames). Estados de Cloudflare: pending, active, moved, deleted, blocked… */
export interface ClienteCloudflare {
  crear(hostname: string): Promise<{ id: string; estado: string }>;
  consultar(id: string): Promise<{ estado: string }>;
}

export function crearClienteCloudflare(token: string, zonaId: string): ClienteCloudflare {
  const base = `https://api.cloudflare.com/client/v4/zones/${zonaId}/custom_hostnames`;
  const llamar = async (url: string, init: RequestInit = {}) => {
    const r = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await r.json().catch(() => null)) as {
      success?: boolean;
      result?: { id: string; status: string };
    } | null;
    // Sin el cuerpo en el error: puede traer el hostname de otro cliente de la zona.
    if (!r.ok || !json?.success || !json.result) throw new Error(`Cloudflare respondió ${r.status}`);
    return json.result;
  };
  return {
    crear: async (hostname) => {
      const r = await llamar(base, {
        method: 'POST',
        body: JSON.stringify({ hostname, ssl: { method: 'http', type: 'dv' } }),
      });
      return { id: r.id, estado: r.status };
    },
    consultar: async (id) => ({ estado: (await llamar(`${base}/${encodeURIComponent(id)}`)).status }),
  };
}

export interface DepsContinuidad {
  prisma: PrismaClient;
  log: Logger;
  redis?: Pick<Redis, 'multi'>;
  /** Dominio base de los subdominios `<slug>.<base>` de cada despacho. */
  baseDomain?: string;
  cloudflare?: ClienteCloudflare;
  anclar?: (llave: string, cuerpo: string) => Promise<void>;
  ahora?: () => Date;
}

const FALLIDO = new Set(['moved', 'deleted', 'blocked']);

/**
 * 1) Registra/consulta en Cloudflare los dominios pendientes y marca `verificado`/`fallido`.
 * 2) Reconstruye la caché de marca (host → JSON) y el SET de CORS de forma atómica (RENAME).
 * Un owner que cambia el dominio a media verificación no hereda el estado: se actualiza solo si
 * `custom_domain` sigue siendo el mismo.
 */
export async function sincronizarDominios(deps: DepsContinuidad) {
  let verificados = 0;
  if (deps.cloudflare) {
    const pendientes = await deps.prisma.organizacion.findMany({
      where: { dominioEstado: 'pendiente', activo: true, customDomain: { not: null } },
      select: { id: true, customDomain: true, cfHostnameId: true },
      take: 50,
    });
    for (const o of pendientes) {
      const dominio = o.customDomain as string;
      try {
        const r = o.cfHostnameId
          ? { id: o.cfHostnameId, ...(await deps.cloudflare.consultar(o.cfHostnameId)) }
          : await deps.cloudflare.crear(dominio);
        const estado = r.estado === 'active' ? 'verificado' : FALLIDO.has(r.estado) ? 'fallido' : 'pendiente';
        await deps.prisma.organizacion.updateMany({
          where: { id: o.id, customDomain: dominio },
          data: {
            cfHostnameId: r.id,
            dominioEstado: estado,
            ...(estado === 'verificado' ? { dominioVerificadoEn: deps.ahora?.() ?? new Date() } : {}),
          },
        });
        if (estado === 'verificado') verificados += 1;
      } catch (err) {
        deps.log.warn(
          { orgId: o.id, err: { message: (err as Error).message } },
          'continuidad: dominio no sincronizado',
        );
      }
    }
  }

  let hosts = 0;
  if (deps.redis && deps.baseDomain) {
    const filas = await deps.prisma.$queryRaw<
      {
        slug: string;
        dominio: string | null;
        org_id: string;
        nombre: string;
        logo_url: string | null;
        color_primario: string | null;
        color_secundario: string | null;
        favicon_url: string | null;
      }[]
    >`
      SELECT o.slug, CASE WHEN o.dominio_estado = 'verificado' THEN o.custom_domain END AS dominio, m.*
        FROM organizaciones o
       CROSS JOIN LATERAL app.marca(NULL, o.slug) m
       WHERE o.activo`;
    const tx = deps.redis.multi();
    const tmpHosts = `${REDIS_MARCA.hosts}:tmp`;
    const tmpCors = `${REDIS_MARCA.cors}:tmp`;
    tx.del(tmpHosts, tmpCors);
    for (const f of filas) {
      const marca = JSON.stringify({
        orgId: f.org_id,
        nombre: f.nombre,
        logoUrl: f.logo_url,
        colorPrimario: f.color_primario,
        colorSecundario: f.color_secundario,
        faviconUrl: f.favicon_url,
      });
      tx.hset(tmpHosts, `${f.slug}.${deps.baseDomain}`, marca);
      hosts += 1;
      if (f.dominio) {
        tx.hset(tmpHosts, f.dominio, marca);
        tx.sadd(tmpCors, `https://${f.dominio}`);
        hosts += 1;
      }
    }
    // RENAME exige que la llave exista: sin despachos o sin dominios verificados, se borra la vigente.
    if (hosts) tx.rename(tmpHosts, REDIS_MARCA.hosts);
    else tx.del(REDIS_MARCA.hosts);
    if (filas.some((f) => f.dominio)) tx.rename(tmpCors, REDIS_MARCA.cors);
    else tx.del(REDIS_MARCA.cors);
    await tx.exec();
  }
  return { verificados, hosts };
}

/** Particiones de `registros_acceso`: crea las próximas y elimina (DROP) las de más de 90 días. */
export async function mantenerParticiones(prisma: PrismaClient) {
  const [r] = await prisma.$queryRaw<{ creadas: number; eliminadas: number }[]>`
    SELECT creadas, eliminadas FROM app.mantener_particiones_acceso()`;
  return r ?? { creadas: 0, eliminadas: 0 };
}

/** Ancla diaria: la cabeza de la cadena de cada despacho a almacenamiento WORM (Object Lock). */
export async function anclarCadena(
  deps: Required<Pick<DepsContinuidad, 'prisma' | 'anclar'>> & { ahora?: () => Date },
) {
  const ahora = deps.ahora?.() ?? new Date();
  const cabezas = await deps.prisma.auditChainHead.findMany({
    orderBy: { orgId: 'asc' },
    select: { orgId: true, ultimoHash: true, updatedAt: true },
  });
  const cuerpo = JSON.stringify({
    generadoEn: ahora.toISOString(),
    cabezas: cabezas.map((c) => ({ orgId: c.orgId, ultimoHash: c.ultimoHash, updatedAt: c.updatedAt.toISOString() })),
  });
  await deps.anclar(`anclas/auditoria/${ahora.toISOString().slice(0, 10)}.json`, cuerpo);
  return { organizaciones: cabezas.length };
}

export async function procesarContinuidad(deps: DepsContinuidad, p: PayloadContinuidad) {
  switch (p.accion) {
    case 'dominios':
      return sincronizarDominios(deps);
    case 'particiones':
      return mantenerParticiones(deps.prisma);
    case 'ancla':
      if (!deps.anclar) throw new Error('Ancla sin almacenamiento configurado');
      return anclarCadena({ prisma: deps.prisma, anclar: deps.anclar, ...(deps.ahora ? { ahora: deps.ahora } : {}) });
  }
}

export async function iniciarContinuidad(opts: DepsContinuidad & { connection: ConnectionOptions }) {
  const queue = new Queue('continuidad', { connection: opts.connection });
  await queue.upsertJobScheduler('dominios', { every: 5 * 60_000 }, { name: 'dominios', data: { accion: 'dominios' } });
  await queue.upsertJobScheduler(
    'particiones',
    { pattern: '15 3 * * *' },
    { name: 'particiones', data: { accion: 'particiones' } },
  );
  if (opts.anclar) {
    await queue.upsertJobScheduler('ancla', { pattern: '30 3 * * *' }, { name: 'ancla', data: { accion: 'ancla' } });
  }
  const worker = new Worker(
    'continuidad',
    async (job: Pick<Job, 'data'>) => procesarContinuidad(opts, Colas.continuidad.parse(job.data)),
    { connection: opts.connection, concurrency: 1 },
  );
  worker.on('failed', (job, err) => opts.log.error({ err, jobId: job?.id }, 'continuidad: job fallido'));
  return { queue, worker };
}
