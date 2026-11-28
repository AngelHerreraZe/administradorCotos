import { drainAuditOutbox, type PrismaClient } from '@admcotos/db';
import { verifyAuditLink } from '@admcotos/security';
import { type ConnectionOptions, type Job, Queue, Worker } from 'bullmq';
import type { Logger } from 'pino';

const LOTE = 500;

/** Drena hasta vaciar el outbox. Separado de BullMQ para probarlo sin Redis. */
export async function drenarTodo(drenar: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let n = LOTE; n === LOTE; total += n) n = await drenar();
  return total;
}

const GENESIS = '0'.repeat(64);

interface FilaLog {
  id: bigint;
  org_id: string;
  coto_id: string | null;
  usuario_id: string | null;
  accion: string;
  recurso_tipo: string;
  recurso_id: string | null;
  datos_antes: unknown;
  datos_despues: unknown;
  metadata: unknown;
  hash_anterior: string;
  hash_integridad: string;
  created_at: Date;
}

/**
 * Recorre la cadena completa de cada despacho (plan §9 5.6): cada registro debe enlazar con el
 * anterior y su HMAC debe recalcularse igual. Una ruptura se registra como error (alerta en Sentry)
 * con el id del registro, nunca con su contenido.
 */
export async function verificarCadena(prisma: PrismaClient, hmacSecret: string, log: Logger) {
  const orgs = await prisma.$queryRaw<{ org_id: string }[]>`SELECT org_id FROM audit_chain_head ORDER BY org_id`;
  const rotas: string[] = [];
  let registros = 0;
  for (const { org_id: org } of orgs) {
    let prev = GENESIS;
    let cursor = 0n;
    for (;;) {
      const filas = await prisma.$queryRaw<FilaLog[]>`
        SELECT * FROM audit_log WHERE org_id = ${org}::uuid AND id > ${cursor} ORDER BY id LIMIT 1000`;
      const rota = filas.find((r) => {
        const ok =
          r.hash_anterior === prev &&
          verifyAuditLink(
            {
              orgId: r.org_id,
              cotoId: r.coto_id,
              usuarioId: r.usuario_id,
              accion: r.accion,
              recursoTipo: r.recurso_tipo,
              recursoId: r.recurso_id,
              timestamp: r.created_at.toISOString(),
              datosAntes: r.datos_antes,
              datosDespues: r.datos_despues,
              metadata: r.metadata,
            },
            prev,
            r.hash_integridad,
            hmacSecret,
          );
        prev = r.hash_integridad;
        registros += 1;
        return !ok;
      });
      if (rota) {
        rotas.push(org);
        log.error({ orgId: org, auditLogId: String(rota.id) }, 'auditoría: cadena rota');
        break;
      }
      const ultima = filas.at(-1);
      if (!ultima) break;
      cursor = ultima.id;
    }
  }
  return { organizaciones: orgs.length, registros, rotas };
}

/**
 * Cadena de auditoría (plan seguridad §9). Un job programado cada 5 s; concurrencia 1 y el
 * advisory lock de drainAuditOutbox garantizan un solo encadenador aunque haya réplicas.
 * Los domingos, además, se verifica la cadena completa.
 * ponytail: la verificación comparte la cola (concurrencia 1) con el drenado y lo pausa mientras dura;
 * el outbox se pone al día después. Pasarla a su propia cola si audit_log crece a millones de filas.
 */
export async function iniciarAuditoria(opts: {
  prisma: PrismaClient;
  connection: ConnectionOptions;
  log: Logger;
  hmacSecret: string;
}) {
  const queue = new Queue('auditoria', { connection: opts.connection });
  await queue.upsertJobScheduler('drenar-outbox', { every: 5_000 }, { name: 'drenar' });
  await queue.upsertJobScheduler('verificar-cadena', { pattern: '0 4 * * 0' }, { name: 'verificar' });

  const worker = new Worker(
    'auditoria',
    async (job: Pick<Job, 'name'>) =>
      job.name === 'verificar'
        ? verificarCadena(opts.prisma, opts.hmacSecret, opts.log)
        : { encadenados: await drenarTodo(() => drainAuditOutbox(opts.prisma, opts.hmacSecret, LOTE)) },
    { connection: opts.connection, concurrency: 1 },
  );
  worker.on('failed', (job, err) => opts.log.error({ err, jobId: job?.id }, 'auditoría: lote fallido'));
  return { queue, worker };
}
