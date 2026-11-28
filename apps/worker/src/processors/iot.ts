import type { PrismaClient } from '@admcotos/db';
import { type ConfigMqtt, eventosEnVentana, eventosParaSql, iniciarPuenteMqtt, type MensajeIot } from '@admcotos/iot';
import type { Logger } from 'pino';

/**
 * Lote recibido por MQTT (mTLS). El broker ata cada certificado a su tópico; aquí se confirma en BD
 * que el dispositivo existe, está activo y pertenece al coto y al tipo del tópico.
 * ponytail: dentro de un mismo coto, un certificado podría declarar el `dispositivoId` de otro
 * dispositivo del mismo tipo; si importa, el broker debe pasar el CN del certificado en el mensaje.
 */
export async function registrarDesdeMqtt(prisma: PrismaClient, m: MensajeIot, ahora = Date.now()) {
  if (!eventosEnVentana(m.eventos, ahora)) throw new Error('Eventos con fecha fuera de ventana');
  const d = await prisma.dispositivoIot.findFirst({
    where: { id: m.dispositivoId, cotoId: m.cotoId, tipo: m.tipo, estado: 'activo' },
    select: { id: true },
  });
  if (!d) throw new Error('Dispositivo no reconocido en ese tópico');
  const [r] = await prisma.$queryRaw<{ recibidos: number; nuevos: number }[]>`
    SELECT recibidos, nuevos FROM app.registrar_eventos_dispositivo(${d.id}::uuid, ${eventosParaSql(m.eventos)}::jsonb)`;
  return r ?? { recibidos: m.eventos.length, nuevos: 0 };
}

export function iniciarPuenteIot(opts: { prisma: PrismaClient; config: ConfigMqtt; log: Logger }) {
  const cliente = iniciarPuenteMqtt({
    config: opts.config,
    log: opts.log,
    registrar: async (m) => {
      await registrarDesdeMqtt(opts.prisma, m);
    },
  });
  return { close: () => cliente.endAsync() };
}
