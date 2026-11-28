import crypto from 'node:crypto';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import { z } from 'zod';

/** Un evento del hub o la pluma (QR, código, RFID, LPR). `eventoId` es único por dispositivo. */
export const EventoIot = z
  .object({
    eventoId: z.string().min(1).max(100),
    fechaHora: z.iso.datetime({ offset: true }),
    tipoMovimiento: z.enum(['entrada', 'salida']),
    tipoPersona: z.enum(['residente', 'visitante', 'proveedor', 'paqueteria', 'emergencia', 'desconocido']),
    metodo: z.enum(['qr', 'codigo', 'rfid', 'lpr', 'manual']),
    autorizado: z.boolean(),
    placa: z
      .string()
      .regex(/^[A-Z0-9-]{1,15}$/)
      .optional(),
    tokenHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();
export type EventoIot = z.infer<typeof EventoIot>;

export const LoteEventos = z.object({ eventos: z.array(EventoIot).min(1).max(500) }).strict();

/**
 * Las particiones de accesos cubren 90 días hacia atrás: un lote offline se acepta hasta 30 días y un
 * hub con el reloj adelantado (más de 5 min) no escribe al futuro.
 */
export function eventosEnVentana(eventos: EventoIot[], ahora = Date.now()): boolean {
  return eventos.every((e) => {
    const t = Date.parse(e.fechaHora);
    return t >= ahora - 30 * 86_400_000 && t <= ahora + 5 * 60_000;
  });
}

/** Forma que esperan `app.registrar_eventos_*` (jsonb_to_recordset en snake_case). */
export function eventosParaSql(eventos: EventoIot[]): string {
  return JSON.stringify(
    eventos.map((e) => ({
      evento_id: e.eventoId,
      fecha_hora: e.fechaHora,
      tipo_movimiento: e.tipoMovimiento,
      tipo_persona: e.tipoPersona,
      metodo: e.metodo,
      autorizado: e.autorizado,
      placa: e.placa ?? null,
      token_hash: e.tokenHash ?? null,
    })),
  );
}

// ─── Lista blanca offline firmada (Ed25519) ───

export const TTL_LISTA_MS = 24 * 3_600_000;

export interface PaseLista {
  tokenHash: string;
  codigo: string | null;
  validoDesde: string;
  validoHasta: string | null;
  usosRestantes: number | null;
}

export interface ListaBlanca {
  cotoId: string;
  dispositivoId: string;
  emitidaEn: string;
  expiraEn: string;
  pases: PaseLista[];
}

/**
 * Firma los bytes exactos de `datos` (el hub verifica esos mismos bytes, sin re-serializar).
 * La llave privada vive solo en la API; el hub trae la pública de fábrica.
 */
export function firmarListaBlanca(
  lista: Omit<ListaBlanca, 'emitidaEn' | 'expiraEn'>,
  llavePrivadaPem: string,
  ahora = new Date(),
): { datos: string; firma: string } {
  const datos = JSON.stringify({
    ...lista,
    emitidaEn: ahora.toISOString(),
    expiraEn: new Date(ahora.getTime() + TTL_LISTA_MS).toISOString(),
  });
  const firma = crypto.sign(null, Buffer.from(datos), crypto.createPrivateKey(llavePrivadaPem)).toString('base64');
  return { datos, firma };
}

/** Lo que corre el hub: rechaza listas alteradas, vencidas o emitidas en el futuro. */
export function verificarListaBlanca(
  datos: string,
  firma: string,
  llavePublicaPem: string,
  ahora = new Date(),
): ListaBlanca {
  const ok = crypto.verify(
    null,
    Buffer.from(datos),
    crypto.createPublicKey(llavePublicaPem),
    Buffer.from(firma, 'base64'),
  );
  if (!ok) throw new Error('Firma de la lista blanca inválida');
  const lista = JSON.parse(datos) as ListaBlanca;
  const emitida = Date.parse(lista.emitidaEn);
  const expira = Date.parse(lista.expiraEn);
  // 5 min de tolerancia al reloj del hub (deriva real del RTC).
  if (!(emitida <= ahora.getTime() + 300_000) || !(ahora.getTime() < expira) || expira - emitida > TTL_LISTA_MS) {
    throw new Error('Lista blanca vencida o con fechas inválidas');
  }
  return lista;
}

// ─── Puente MQTT 5 con mTLS ───

const TOPICO = /^coto\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([a-z_]{2,30})$/;

export const MensajeMqtt = z.object({ dispositivoId: z.uuid(), eventos: z.array(EventoIot).min(1).max(500) }).strict();

export interface MensajeIot {
  cotoId: string;
  tipo: string;
  dispositivoId: string;
  eventos: EventoIot[];
}

/** `coto/<cotoId>/<tipo>` + JSON `{ dispositivoId, eventos }`. Devuelve null si no cumple. */
export function parsearMensaje(topico: string, payload: Buffer): MensajeIot | null {
  const m = TOPICO.exec(topico);
  if (!m?.[1] || !m[2]) return null;
  let json: unknown;
  try {
    json = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  const r = MensajeMqtt.safeParse(json);
  return r.success ? { cotoId: m[1], tipo: m[2], ...r.data } : null;
}

export interface ConfigMqtt {
  url: string;
  ca: string;
  cert: string;
  key: string;
  clientId?: string;
}

/** mTLS o nada: nunca se conecta sin TLS ni sin verificar el certificado del broker. */
export function opcionesMqtt(c: ConfigMqtt): IClientOptions {
  if (!c.url.startsWith('mqtts://')) throw new Error('El broker MQTT debe usar mqtts:// (mTLS)');
  if (!c.ca || !c.cert || !c.key) throw new Error('mTLS requiere CA, certificado y llave del puente');
  return {
    protocolVersion: 5,
    ca: c.ca,
    cert: c.cert,
    key: c.key,
    rejectUnauthorized: true,
    clientId: c.clientId ?? `puente-${crypto.randomUUID()}`,
    clean: true,
    reconnectPeriod: 5_000,
  };
}

/**
 * Se suscribe a `coto/+/+` (QoS 1) y entrega cada lote válido a `registrar`. El broker ata cada
 * certificado de dispositivo a su tópico (ACL); `registrar` verifica en BD que el dispositivo
 * pertenezca al coto. Reentregas QoS 1 son inocuas: la BD es idempotente por evento.
 */
export function iniciarPuenteMqtt(opts: {
  config: ConfigMqtt;
  registrar: (m: MensajeIot) => Promise<void>;
  log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}): MqttClient {
  const cliente = mqtt.connect(opts.config.url, opcionesMqtt(opts.config));
  cliente.on('connect', () => {
    cliente.subscribe('coto/+/+', { qos: 1 });
    opts.log.info({}, 'puente MQTT conectado');
  });
  cliente.on('error', (err) => opts.log.warn({ err: { name: err.name, message: err.message } }, 'puente MQTT: error'));
  cliente.on('message', (topico, payload) => {
    const msg = parsearMensaje(topico, payload);
    // Sin payload en el log: puede traer placas.
    if (!msg) return opts.log.warn({ topico }, 'puente MQTT: mensaje inválido descartado');
    opts
      .registrar(msg)
      .catch((err: Error) =>
        opts.log.warn(
          { cotoId: msg.cotoId, err: { name: err.name, message: err.message } },
          'puente MQTT: lote no registrado',
        ),
      );
  });
  return cliente;
}
