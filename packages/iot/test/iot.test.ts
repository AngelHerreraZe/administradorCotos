import crypto from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  eventosParaSql,
  firmarListaBlanca,
  LoteEventos,
  opcionesMqtt,
  parsearMensaje,
  TTL_LISTA_MS,
  verificarListaBlanca,
} from '../src/index.ts';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUB = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const COTO = '11111111-1111-4111-8111-111111111111';
const DISP = '22222222-2222-4222-8222-222222222222';
const evento = {
  eventoId: 'e1',
  fechaHora: '2026-11-28T10:00:00.000Z',
  tipoMovimiento: 'entrada',
  tipoPersona: 'visitante',
  metodo: 'qr',
  autorizado: true,
  tokenHash: 'a'.repeat(64),
};

describe('lista blanca offline (Ed25519, TTL 24 h)', () => {
  const ahora = new Date('2026-11-28T12:00:00Z');
  const { datos, firma } = firmarListaBlanca({ cotoId: COTO, dispositivoId: DISP, pases: [] }, PRIV, ahora);

  test('el hub acepta la lista íntegra y vigente', () => {
    expect(verificarListaBlanca(datos, firma, PUB, ahora).cotoId).toBe(COTO);
  });

  test('rechaza una lista alterada, firmada con otra llave o vencida', () => {
    const alterada = datos.replace('"pases":[]', `"pases":[{"tokenHash":"${'b'.repeat(64)}"}]`);
    expect(() => verificarListaBlanca(alterada, firma, PUB, ahora)).toThrow(/Firma/);
    const otra = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => verificarListaBlanca(datos, firma, otra, ahora)).toThrow(/Firma/);
    const despues = new Date(ahora.getTime() + TTL_LISTA_MS + 1);
    expect(() => verificarListaBlanca(datos, firma, PUB, despues)).toThrow(/vencida/);
    const antes = new Date(ahora.getTime() - 3_600_000); // reloj del hub atrasado una hora
    expect(() => verificarListaBlanca(datos, firma, PUB, antes)).toThrow(/vencida/);
  });
});

describe('eventos y puente MQTT', () => {
  test('lote validado y convertido a la forma de la función SQL', () => {
    expect(LoteEventos.safeParse({ eventos: [evento] }).success).toBe(true);
    expect(LoteEventos.safeParse({ eventos: [{ ...evento, extra: 1 }] }).success).toBe(false);
    expect(LoteEventos.safeParse({ eventos: [] }).success).toBe(false);
    expect(JSON.parse(eventosParaSql([evento as never]))).toEqual([
      {
        evento_id: 'e1',
        fecha_hora: evento.fechaHora,
        tipo_movimiento: 'entrada',
        tipo_persona: 'visitante',
        metodo: 'qr',
        autorizado: true,
        placa: null,
        token_hash: evento.tokenHash,
      },
    ]);
  });

  test('solo tópicos coto/<uuid>/<tipo> con payload válido', () => {
    const payload = Buffer.from(JSON.stringify({ dispositivoId: DISP, eventos: [evento] }));
    expect(parsearMensaje(`coto/${COTO}/pluma_vehicular`, payload)).toMatchObject({
      cotoId: COTO,
      tipo: 'pluma_vehicular',
      dispositivoId: DISP,
    });
    expect(parsearMensaje(`coto/${COTO}/pluma/extra`, payload)).toBeNull();
    expect(parsearMensaje('coto/no-uuid/hub', payload)).toBeNull();
    expect(parsearMensaje(`coto/${COTO}/hub`, Buffer.from('{no json'))).toBeNull();
  });

  test('sin mqtts:// ni certificados no hay conexión; el broker siempre se verifica', () => {
    const base = { url: 'mqtts://broker:8883', ca: 'CA', cert: 'CERT', key: 'KEY' };
    expect(opcionesMqtt(base)).toMatchObject({ rejectUnauthorized: true, protocolVersion: 5 });
    expect(() => opcionesMqtt({ ...base, url: 'mqtt://broker:1883' })).toThrow(/mqtts/);
    expect(() => opcionesMqtt({ ...base, cert: '' })).toThrow(/mTLS/);
  });
});
