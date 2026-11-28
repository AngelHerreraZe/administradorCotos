import crypto from 'node:crypto';
import type { PrismaClient } from '@admcotos/db';
import { verificarListaBlanca } from '@admcotos/iot';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { pino } from 'pino';
import { beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { loadEnv } from '../src/env.ts';
import { generarLlave, hashLlave } from '../src/lib/llaves.ts';
import { ipPermitida } from '../src/middleware/auth.ts';
import type { CacheMarca, Deps, LimitadorTasa } from '../src/types.ts';

const ISSUER = 'https://test.supabase.co/auth/v1';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const COTO_ID = '33333333-3333-4333-8333-333333333333';
const OTRO_COTO_ID = '99999999-9999-4999-8999-999999999999';
const ORG_ID = '88888888-8888-4888-8888-888888888888';
const UNIDAD_ID = '44444444-4444-4444-8444-444444444444';
const ID = '77777777-7777-4777-8777-777777777777';
const DISP_ID = '66666666-6666-4666-8666-666666666666';
const PARTNER_USER = '55555555-5555-4555-8555-555555555555';
const fecha = new Date('2026-11-27T12:00:00Z');
const hora = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);

const { privateKey: edPriv, publicKey: edPub } = crypto.generateKeyPairSync('ed25519');
const PEM_PRIV = edPriv.export({ type: 'pkcs8', format: 'pem' }).toString();
const PEM_PUB = edPub.export({ type: 'spki', format: 'pem' }).toString();

process.env.DB_CTX_SECRET ??= 'ab'.repeat(32);
const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://app_service:x@localhost:5432/test',
  DB_CTX_SECRET: 'ab'.repeat(32),
  SUPABASE_URL: 'https://test.supabase.co',
  REDIS_URL: 'redis://localhost:6379',
  CORS_ORIGINS: 'https://app.admcotos.mx',
  IOT_LISTA_PRIVATE_KEY: PEM_PRIV.replace(/\n/g, '\\n'), // como llega en un .env de una línea
});

let jwks: ReturnType<typeof createLocalJWKSet>;
let token: string;
beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  const jwk = await exportJWK(pair.publicKey);
  Object.assign(jwk, { kid: 'k1', alg: 'ES256', use: 'sig' });
  jwks = createLocalJWKSet({ keys: [jwk] });
  token = await new SignJWT({ aal: 'aal2' })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience('authenticated')
    .setSubject('11111111-1111-4111-8111-111111111111')
    .setExpirationTime('5m')
    .sign(pair.privateKey);
});

const pgError = (codigo: string, mensaje = 'x') =>
  Object.assign(new Error('Raw query failed'), {
    meta: { driverAdapterError: { cause: { originalCode: codigo, originalMessage: mensaje } } },
  });
const prismaError = (code: string) => Object.assign(new Error(code), { code });

/** Limitador que cuenta por (prefijo, clave) y rechaza al pasar del límite, como RateLimiterRedis. */
function limitadorContando() {
  const usos = new Map<string, number>();
  const limitador: LimitadorTasa = {
    async consumir(clave, puntos, _dur, prefijo) {
      const k = `${prefijo}:${clave}`;
      usos.set(k, (usos.get(k) ?? 0) + 1);
      if ((usos.get(k) ?? 0) > puntos) {
        const { RateLimiterRes } = await import('rate-limiter-flexible');
        throw new RateLimiterRes(0, 1000);
      }
    },
  };
  return { limitador, usos };
}

function app(tx: Record<string, unknown>, extra: Partial<Deps> = {}, raiz: Record<string, unknown> = {}) {
  const prisma = {
    $queryRaw: async () => [{ id: USER_ID }],
    $transaction: async (fn: (t: unknown) => Promise<unknown>) =>
      fn({ $executeRaw: async () => 1, $queryRaw: async () => [{ ok: true }], ...tx }),
    ...raiz,
  } as unknown as PrismaClient;
  return createApp({
    env,
    prisma,
    log: pino({ level: 'silent' }),
    jwks,
    limitador: { async consumir() {} },
    encolarCorreo: async () => {},
    ...extra,
  });
}

const pedir = (
  a: ReturnType<typeof app>,
  metodo: string,
  ruta: string,
  body?: unknown,
  headers: Record<string, string> = {},
  bindings?: unknown,
) =>
  a.request(
    `/api/v1${ruta}`,
    {
      method: metodo,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    bindings,
  );

describe('5.1 pases de visita y caseta', () => {
  const pase = {
    id: ID,
    unidadId: UNIDAD_ID,
    nombreInvitado: 'Ana Ruiz López',
    tipo: 'unico',
    codigoNumerico: '123456',
    validoDesde: fecha,
    validoHasta: new Date('2026-11-28T12:00:00Z'),
    maxUsos: 1,
    usosActuales: 0,
    estado: 'activo',
    createdAt: fecha,
  };

  test('crear: token solo al crear, código reintentado si choca, 422, 403, idempotencia y 404', async () => {
    const creados: Record<string, unknown>[] = [];
    let chocar = 1;
    let duplicado: typeof pase | null = null;
    let rls = false;
    const a = app({
      unidad: {
        findUnique: async (q: { where: { id: string } }) => (q.where.id === OTRO_COTO_ID ? null : { cotoId: COTO_ID }),
      },
      invitacionAcceso: {
        findUnique: async () => duplicado,
        create: async (q: { data: Record<string, unknown> }) => {
          if (rls) throw pgError('42501');
          if (q.data.codigoNumerico && chocar-- > 0) throw prismaError('P2002'); // código ya activo en el coto
          creados.push(q.data);
          return { ...pase, codigoNumerico: q.data.codigoNumerico ?? null };
        },
      },
    });
    const nuevo = { nombreInvitado: 'Ana Ruiz López', conCodigo: true, validoHasta: '2026-12-31T00:00:00Z' };
    const ok = await pedir(a, 'POST', `/unidades/${UNIDAD_ID}/pases`, {
      ...nuevo,
      validoHasta: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(ok.status).toBe(201);
    const cuerpo = (await ok.json()) as { token: string; codigo: string };
    expect(cuerpo.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cuerpo.codigo).toMatch(/^\d{6}$/);
    expect(creados).toHaveLength(1); // el primer código chocó y se reintentó
    // En BD solo el SHA-256 del token
    expect(creados[0]?.tokenHash).toBe(crypto.createHash('sha256').update(cuerpo.token).digest('hex'));
    expect(JSON.stringify(creados)).not.toContain(cuerpo.token);

    // 422: código sin fin, código de más de 7 días, nombre vacío
    expect(
      (await pedir(a, 'POST', `/unidades/${UNIDAD_ID}/pases`, { nombreInvitado: 'Ana', conCodigo: true })).status,
    ).toBe(422);
    expect(
      (
        await pedir(a, 'POST', `/unidades/${UNIDAD_ID}/pases`, {
          ...nuevo,
          validoHasta: new Date(Date.now() + 9 * 86_400_000).toISOString(),
        })
      ).status,
    ).toBe(422);
    expect((await pedir(a, 'POST', `/unidades/${UNIDAD_ID}/pases`, { nombreInvitado: '' })).status).toBe(422);
    // 404: unidad de otro coto (no visible)
    expect((await pedir(a, 'POST', `/unidades/${OTRO_COTO_ID}/pases`, { nombreInvitado: 'Ana' })).status).toBe(404);
    // 403: unidad visible pero ajena (el vecino) → RLS rechaza el INSERT
    rls = true;
    expect((await pedir(a, 'POST', `/unidades/${UNIDAD_ID}/pases`, { nombreInvitado: 'Ana' })).status).toBe(403);
    rls = false;
    // Idempotencia: reintento devuelve el existente, sin token
    duplicado = pase;
    const re = await pedir(
      a,
      'POST',
      `/unidades/${UNIDAD_ID}/pases`,
      { nombreInvitado: 'Ana' },
      { 'Idempotency-Key': crypto.randomUUID() },
    );
    expect(re.status).toBe(200);
    expect(((await re.json()) as { token: null }).token).toBeNull();
  });

  test('listar (sin token), revocar (409/404/403) y validar en caseta', async () => {
    let estado = 'activo';
    let esDeLaUnidad = true;
    let veLosPases = true;
    let validarError: Error | null = null;
    const claves: unknown[] = [];
    const a = app({
      unidad: {
        findUnique: async (q: { where: { id: string } }) => (q.where.id === OTRO_COTO_ID ? null : { cotoId: COTO_ID }),
      },
      invitacionAcceso: {
        findMany: async () => [pase],
        findUnique: async (q: { where: { id: string } }) => (q.where.id === OTRO_COTO_ID ? null : { estado }),
        update: async () => {
          if (!esDeLaUnidad) throw prismaError('P2025');
          return { ...pase, estado: 'revocado' };
        },
      },
      $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
        if (s.join('?').includes('validar_acceso')) {
          if (validarError) throw validarError;
          expect(v.slice(0, 3)).toEqual([COTO_ID, 'a'.repeat(64), null]);
          claves.push(v[3]);
          return [{ autorizado: true, motivo: 'Adelante', invitado: 'Ana', unidad: '101' }];
        }
        if (s.join('?').includes('unidades_mias')) return [{ ok: veLosPases }];
        return [{ ok: true }];
      },
    });
    const lista = (await (await pedir(a, 'GET', `/unidades/${UNIDAD_ID}/pases?estado=activo`)).json()) as {
      datos: object[];
    };
    expect(lista.datos[0]).not.toHaveProperty('token');
    expect(lista.datos[0]).not.toHaveProperty('tokenHash');
    expect((await pedir(a, 'GET', `/unidades/${UNIDAD_ID}/pases?estado=x`)).status).toBe(422);
    expect((await pedir(a, 'GET', `/unidades/${OTRO_COTO_ID}/pases`)).status).toBe(404);
    // La caseta (guardia) ve la unidad por RLS pero no sus pases: nunca apellidos ni códigos
    veLosPases = false;
    expect((await pedir(a, 'GET', `/unidades/${UNIDAD_ID}/pases`)).status).toBe(403);
    veLosPases = true;
    expect((await pedir(a, 'POST', '/pases/no-es-uuid/revocar')).status).toBe(422);

    expect((await pedir(a, 'POST', `/pases/${ID}/revocar`)).status).toBe(200);
    expect((await pedir(a, 'POST', `/pases/${OTRO_COTO_ID}/revocar`)).status).toBe(404);
    esDeLaUnidad = false;
    expect((await pedir(a, 'POST', `/pases/${ID}/revocar`)).status).toBe(403);
    estado = 'usado';
    expect((await pedir(a, 'POST', `/pases/${ID}/revocar`)).status).toBe(409);

    const v = await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/validar`, { tokenHash: 'a'.repeat(64) });
    expect(await v.json()).toEqual({ autorizado: true, motivo: 'Adelante', invitado: 'Ana', unidad: '101' });
    // Idempotency-Key viaja a la función: el reintento devuelve el mismo resultado sin otro uso (rls.test.ts)
    const k = crypto.randomUUID();
    await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/validar`, { tokenHash: 'a'.repeat(64) }, { 'Idempotency-Key': k });
    expect(claves).toEqual([null, k]);
    expect(
      (await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/validar`, { tokenHash: 'a'.repeat(64), codigo: '123456' }))
        .status,
    ).toBe(422);
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/validar`, { codigo: '12' })).status).toBe(422);
    validarError = pgError('UA403', 'Sin permiso de caseta en este coto');
    expect((await pedir(a, 'POST', `/cotos/${OTRO_COTO_ID}/caseta/validar`, { codigo: '123456' })).status).toBe(403);
  });

  test('registros manuales (entrada y salida): hora actual, idempotentes; esperados sin datos de más', async () => {
    let duplicar = false;
    let guardia = true;
    const datos: Record<string, unknown>[] = [];
    const a = app({
      registroAcceso: {
        create: async (q: { data: Record<string, unknown> }) => {
          if (!guardia) throw pgError('42501');
          if (duplicar) throw prismaError('P2002');
          datos.push(q.data);
          return { id: ID, tipoMovimiento: q.data.tipoMovimiento, fechaHora: q.data.fechaHora };
        },
        findUnique: async () => ({ id: ID, tipoMovimiento: 'entrada', fechaHora: fecha }),
      },
      $queryRaw: async (s: TemplateStringsArray) =>
        s.join('?').includes('cotos_guardia')
          ? [{ ok: guardia }]
          : [{ nombre: 'Ana', unidad: '101', tipo: 'unico', valido_desde: fecha, valido_hasta: null }],
    });
    const ahora = new Date().toISOString();
    const body = { tipoPersona: 'proveedor', nombre: 'Gas Express', placa: 'jkl-123', fechaHora: ahora };
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/registros`, body)).status).toBe(201);
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/salida`, body)).status).toBe(201);
    expect(datos.map((d) => d.tipoMovimiento)).toEqual(['entrada', 'salida']);
    expect(datos[0]).toMatchObject({ guardiaId: USER_ID, metodo: 'manual', placa: 'JKL-123' });
    // 422: hora de hace 1 h (no se puede antedatar), tipo inválido
    const antes = new Date(Date.now() - 3_600_000).toISOString();
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/registros`, { ...body, fechaHora: antes })).status).toBe(
      422,
    );
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/registros`, { ...body, tipoPersona: 'x' })).status).toBe(
      422,
    );
    // Idempotencia
    const llave = { 'Idempotency-Key': crypto.randomUUID() };
    duplicar = true;
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/registros`, body, llave)).status).toBe(200);
    duplicar = false;

    const esp = await pedir(a, 'GET', `/cotos/${COTO_ID}/caseta/esperados?fecha=2026-11-27`);
    expect(await esp.json()).toEqual({
      datos: [{ nombre: 'Ana', unidad: '101', tipo: 'unico', validoDesde: fecha.toISOString(), validoHasta: null }],
    });
    expect((await pedir(a, 'GET', `/cotos/${COTO_ID}/caseta/esperados?fecha=27-11-2026`)).status).toBe(422);
    guardia = false; // residente u otro coto
    expect((await pedir(a, 'GET', `/cotos/${OTRO_COTO_ID}/caseta/esperados?fecha=2026-11-27`)).status).toBe(403);
    expect((await pedir(a, 'POST', `/cotos/${OTRO_COTO_ID}/caseta/registros`, body)).status).toBe(403);
    // /salida: mismas reglas que la entrada
    expect((await pedir(a, 'POST', `/cotos/${OTRO_COTO_ID}/caseta/salida`, body)).status).toBe(403);
    guardia = true;
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/salida`, { ...body, fechaHora: antes })).status).toBe(422);
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/salida`, { ...body, placa: '?' })).status).toBe(422);
    duplicar = true;
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/caseta/salida`, body, llave)).status).toBe(200);
  });
});

describe('5.2 IoT', () => {
  const disp = {
    id: DISP_ID,
    cotoId: COTO_ID,
    nombre: 'Pluma',
    tipo: 'hub',
    macAddress: null,
    estado: 'activo',
    createdAt: fecha,
  };

  test('alta (llave una vez, idempotente), listado y revocación', async () => {
    let duplicar = false;
    let admin = true;
    let estado = 'activo';
    const guardados: Record<string, unknown>[] = [];
    const a = app({
      dispositivoIot: {
        create: async (q: { data: Record<string, unknown> }) => {
          if (!admin) throw pgError('42501');
          if (duplicar) throw prismaError('P2002');
          guardados.push(q.data);
          return disp;
        },
        findUnique: async (q: { where: { id?: string } }) =>
          q.where.id === OTRO_COTO_ID ? null : q.where.id ? { estado } : disp,
        findMany: async () => [disp],
        update: async () => {
          if (!admin) throw prismaError('P2025');
          return { ...disp, estado: 'revocado' };
        },
      },
      $queryRaw: async () => [{ ok: admin }],
    });
    const r = await pedir(a, 'POST', `/cotos/${COTO_ID}/dispositivos`, { nombre: 'Pluma', tipo: 'hub' });
    expect(r.status).toBe(201);
    const { llave } = (await r.json()) as { llave: string };
    expect(llave).toMatch(/^ac_dev_[0-9A-Za-z]{43}$/);
    expect(guardados[0]?.apiKeyHash).toBe(hashLlave(llave));
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/dispositivos`, { nombre: 'X', tipo: 'tostador' })).status).toBe(
      422,
    );
    const k = { 'Idempotency-Key': crypto.randomUUID() };
    duplicar = true;
    const re = await pedir(a, 'POST', `/cotos/${COTO_ID}/dispositivos`, { nombre: 'Pluma', tipo: 'hub' }, k);
    expect(re.status).toBe(200);
    expect((await pedir(a, 'GET', '/cotos/no-es-uuid/dispositivos')).status).toBe(422);
    expect((await pedir(a, 'POST', '/dispositivos/no-es-uuid/revocar')).status).toBe(422);
    expect(((await re.json()) as { llave: null }).llave).toBeNull();
    duplicar = false;
    expect((await pedir(a, 'GET', `/cotos/${COTO_ID}/dispositivos`)).status).toBe(200);
    expect((await pedir(a, 'POST', `/dispositivos/${ID}/revocar`)).status).toBe(200);
    expect((await pedir(a, 'POST', `/dispositivos/${OTRO_COTO_ID}/revocar`)).status).toBe(404);
    admin = false; // guardia, residente u otro coto
    expect((await pedir(a, 'POST', `/cotos/${OTRO_COTO_ID}/dispositivos`, { nombre: 'X', tipo: 'hub' })).status).toBe(
      403,
    );
    expect((await pedir(a, 'GET', `/cotos/${OTRO_COTO_ID}/dispositivos`)).status).toBe(403);
    expect((await pedir(a, 'POST', `/dispositivos/${ID}/revocar`)).status).toBe(403);
    estado = 'revocado';
    admin = true;
    expect((await pedir(a, 'POST', `/dispositivos/${ID}/revocar`)).status).toBe(409);
  });

  test('hub: llave obligatoria, eventos idempotentes, ventana de fechas, límite por dispositivo y lista firmada', async () => {
    const { llave } = generarLlave('ac_dev_');
    const lotes: unknown[][] = [];
    const { limitador } = limitadorContando();
    const a = app(
      {},
      { limitador },
      {
        $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
          const sql = s.join('?');
          if (sql.includes('dispositivo_por_llave'))
            return v[0] === hashLlave(llave) ? [{ dispositivo_id: DISP_ID, coto_id: COTO_ID }] : [];
          if (sql.includes('registrar_eventos_iot')) {
            lotes.push(v);
            return [{ recibidos: 1, nuevos: lotes.length === 1 ? 1 : 0 }];
          }
          if (sql.includes('lista_blanca_iot'))
            return [
              {
                token_hash: 'a'.repeat(64),
                codigo: '123456',
                valido_desde: fecha,
                valido_hasta: null,
                usos_restantes: 1,
              },
            ];
          return [];
        },
      },
    );
    const hub = (metodo: string, ruta: string, body?: unknown, k = llave) =>
      a.request(`/api/v1${ruta}`, {
        method: metodo,
        headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    const evento = {
      eventoId: 'e1',
      fechaHora: new Date().toISOString(),
      tipoMovimiento: 'entrada',
      tipoPersona: 'visitante',
      metodo: 'qr',
      autorizado: true,
      tokenHash: 'a'.repeat(64),
    };
    expect((await hub('POST', '/iot/eventos', { eventos: [evento] }, 'ac_dev_falsa')).status).toBe(401);
    expect((await hub('POST', '/iot/eventos', { eventos: [evento] }, token)).status).toBe(401); // un JWT no sirve aquí
    expect(await (await hub('POST', '/iot/eventos', { eventos: [evento] })).json()).toEqual({
      recibidos: 1,
      nuevos: 1,
    });
    expect(await (await hub('POST', '/iot/eventos', { eventos: [evento] })).json()).toEqual({
      recibidos: 1,
      nuevos: 0,
    });
    expect(String(lotes[0]?.[0])).toBe(hashLlave(llave)); // se manda el hash, nunca la llave
    expect(JSON.parse(String(lotes[0]?.[1]))[0]).toMatchObject({ evento_id: 'e1', token_hash: 'a'.repeat(64) });
    expect((await hub('POST', '/iot/eventos', { eventos: [] })).status).toBe(422);
    const viejo = { ...evento, fechaHora: new Date(Date.now() - 40 * 86_400_000).toISOString() };
    expect((await hub('POST', '/iot/eventos', { eventos: [viejo] })).status).toBe(422);

    const lista = (await (await hub('GET', '/iot/lista-blanca')).json()) as { datos: string; firma: string };
    const verificada = verificarListaBlanca(lista.datos, lista.firma, PEM_PUB);
    expect(verificada).toMatchObject({ cotoId: COTO_ID, dispositivoId: DISP_ID, pases: [{ codigo: '123456' }] });

    // 120/min por dispositivo
    let ultimo = 200;
    for (let i = 0; i < 120 && ultimo !== 429; i++) ultimo = (await hub('GET', '/iot/lista-blanca')).status;
    expect(ultimo).toBe(429);

    const sinFirma = createApp({
      env: { ...env, IOT_LISTA_PRIVATE_KEY: undefined },
      prisma: { $queryRaw: async () => [{ dispositivo_id: DISP_ID, coto_id: COTO_ID }] } as unknown as PrismaClient,
      log: pino({ level: 'silent' }),
      jwks,
      limitador: { async consumir() {} },
      encolarCorreo: async () => {},
    });
    const r503 = await sinFirma.request('/api/v1/iot/lista-blanca', { headers: { Authorization: `Bearer ${llave}` } });
    expect(r503.status).toBe(503);
  });
});

describe('5.3 amenidades', () => {
  const amen = {
    id: ID,
    cotoId: COTO_ID,
    nombre: 'Palapa',
    tipo: null,
    capacidadMax: null,
    activo: true,
    horaApertura: hora('09:00'),
    horaCierre: hora('21:00'),
    duracionBloqueMin: 60,
    maxReservasMes: 2,
    requiereAlCorriente: true,
  };
  const res = {
    id: ID,
    amenidadId: ID,
    unidadId: UNIDAD_ID,
    fecha: new Date('2030-03-10T00:00:00Z'),
    horaInicio: hora('10:00'),
    horaFin: hora('12:00'),
    estado: 'confirmada',
  };

  test('alta y reglas (admin), listado, reservar con reglas en SQL, idempotencia, ocupación y cancelar', async () => {
    let admin = true;
    let duplicar = false;
    let reservaPrevia: typeof res | null = null;
    let errorReserva: Error | null = null;
    let estadoRes = 'confirmada';
    const llamadas: unknown[][] = [];
    const a = app({
      amenidad: {
        create: async (q: { data: { horaApertura: Date } }) => {
          if (!admin) throw pgError('42501');
          if (duplicar) throw prismaError('P2002');
          expect(q.data.horaApertura.toISOString()).toBe('1970-01-01T09:00:00.000Z');
          return amen;
        },
        findUnique: async (q: { where: { id?: string } }) => (q.where.id === OTRO_COTO_ID ? null : amen),
        findMany: async () => [amen],
        update: async () => {
          if (!admin) throw prismaError('P2025');
          return { ...amen, maxReservasMes: 4 };
        },
      },
      reservacion: {
        findUnique: async (q: { where: { id?: string; claveIdempotencia?: string } }) =>
          q.where.claveIdempotencia
            ? reservaPrevia
            : q.where.id === OTRO_COTO_ID
              ? null
              : { ...res, estado: estadoRes },
        findMany: async () => [res],
        update: async () => {
          if (!admin) throw prismaError('P2025');
          return { ...res, estado: 'cancelada' };
        },
      },
      $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
        const sql = s.join('?');
        if (sql.includes('reservar_amenidad')) {
          llamadas.push(v);
          if (errorReserva) throw errorReserva;
          return [{ id: ID }];
        }
        if (sql.includes('ocupacion_amenidad'))
          return [{ fecha: res.fecha, hora_inicio: res.horaInicio, hora_fin: res.horaFin }];
        return [{ ok: admin }];
      },
    });
    const nueva = { nombre: 'Palapa', horaApertura: '09:00', horaCierre: '21:00', maxReservasMes: 2 };
    const c = await pedir(a, 'POST', `/cotos/${COTO_ID}/amenidades`, nueva);
    expect(c.status).toBe(201);
    expect(await c.json()).toMatchObject({ horaApertura: '09:00', horaCierre: '21:00', duracionBloqueMin: 60 });
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/amenidades`, { ...nueva, horaCierre: '08:00' })).status).toBe(
      422,
    );
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/amenidades`, { ...nueva, horaApertura: '9am' })).status).toBe(
      422,
    );
    const k = { 'Idempotency-Key': crypto.randomUUID() };
    duplicar = true;
    expect((await pedir(a, 'POST', `/cotos/${COTO_ID}/amenidades`, nueva, k)).status).toBe(200);
    duplicar = false;
    expect((await pedir(a, 'GET', `/cotos/${COTO_ID}/amenidades`)).status).toBe(200);
    expect((await pedir(a, 'PATCH', `/amenidades/${ID}`, { maxReservasMes: 4 })).status).toBe(200);
    expect((await pedir(a, 'PATCH', `/amenidades/${ID}`, {})).status).toBe(422);
    expect((await pedir(a, 'PATCH', `/amenidades/${OTRO_COTO_ID}`, { activo: false })).status).toBe(404);

    const reserva = { unidadId: UNIDAD_ID, fecha: '2030-03-10', horaInicio: '10:00', bloques: 2 };
    const r = await pedir(a, 'POST', `/amenidades/${ID}/reservaciones`, reserva);
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ fecha: '2030-03-10', horaInicio: '10:00', horaFin: '12:00' });
    expect(llamadas[0]?.slice(0, 5)).toEqual([ID, UNIDAD_ID, '2030-03-10', '10:00', 2]);
    expect(
      (await pedir(a, 'POST', `/amenidades/${ID}/reservaciones`, { ...reserva, horaInicio: '25:00' })).status,
    ).toBe(422);
    errorReserva = pgError('UA409', 'Ese horario ya está apartado');
    const choque = await pedir(a, 'POST', `/amenidades/${ID}/reservaciones`, reserva);
    expect(choque.status).toBe(409);
    expect(((await choque.json()) as { title: string }).title).toBe('Ese horario ya está apartado');
    errorReserva = pgError('UA422', 'Fuera del horario de la amenidad');
    expect((await pedir(a, 'POST', `/amenidades/${ID}/reservaciones`, reserva)).status).toBe(422);
    errorReserva = pgError('UA404', 'Amenidad no encontrada'); // otro coto
    expect((await pedir(a, 'POST', `/amenidades/${OTRO_COTO_ID}/reservaciones`, reserva)).status).toBe(404);
    errorReserva = pgError('42501'); // unidad ajena
    expect((await pedir(a, 'POST', `/amenidades/${ID}/reservaciones`, reserva)).status).toBe(403);
    errorReserva = null;
    reservaPrevia = res;
    expect(
      (await pedir(a, 'POST', `/amenidades/${ID}/reservaciones`, reserva, { 'Idempotency-Key': crypto.randomUUID() }))
        .status,
    ).toBe(200);

    const oc = await pedir(a, 'GET', `/amenidades/${ID}/ocupacion?desde=2030-03-01&hasta=2030-03-31`);
    expect(await oc.json()).toEqual({ datos: [{ fecha: '2030-03-10', horaInicio: '10:00', horaFin: '12:00' }] });
    expect((await pedir(a, 'GET', `/amenidades/${ID}/ocupacion?desde=2030-03-31&hasta=2030-03-01`)).status).toBe(422);
    expect(
      (await pedir(a, 'GET', `/amenidades/${OTRO_COTO_ID}/ocupacion?desde=2030-03-01&hasta=2030-03-31`)).status,
    ).toBe(404);
    expect((await pedir(a, 'GET', `/amenidades/${ID}/reservaciones?desde=2030-03-01&hasta=2030-03-31`)).status).toBe(
      200,
    );
    expect((await pedir(a, 'GET', `/amenidades/${ID}/reservaciones?desde=2030-03-31&hasta=2030-03-01`)).status).toBe(
      422,
    );
    expect(
      (await pedir(a, 'GET', `/amenidades/${OTRO_COTO_ID}/reservaciones?desde=2030-03-01&hasta=2030-03-31`)).status,
    ).toBe(404);
    expect((await pedir(a, 'POST', '/reservaciones/no-es-uuid/cancelar')).status).toBe(422);

    expect((await pedir(a, 'POST', `/reservaciones/${ID}/cancelar`)).status).toBe(200);
    expect((await pedir(a, 'POST', `/reservaciones/${OTRO_COTO_ID}/cancelar`)).status).toBe(404);
    admin = false; // residente con reservación ajena, o sin ser admin
    expect((await pedir(a, 'POST', `/reservaciones/${ID}/cancelar`)).status).toBe(403);
    expect((await pedir(a, 'POST', `/cotos/${OTRO_COTO_ID}/amenidades`, nueva)).status).toBe(403);
    expect((await pedir(a, 'GET', `/cotos/${OTRO_COTO_ID}/amenidades`)).status).toBe(403);
    expect((await pedir(a, 'PATCH', `/amenidades/${ID}`, { maxReservasMes: 9 })).status).toBe(403);
    estadoRes = 'cancelada';
    admin = true;
    expect((await pedir(a, 'POST', `/reservaciones/${ID}/cancelar`)).status).toBe(409);
  });
});

describe('5.4 marca blanca y CORS dinámico', () => {
  const marca = JSON.stringify({
    orgId: ORG_ID,
    nombre: 'Despacho Alfa',
    logoUrl: null,
    colorPrimario: '#1E40AF',
    colorSecundario: null,
    faviconUrl: null,
  });
  const cacheMarca: CacheMarca = {
    marca: async (host) => (host === 'alfa.admcotos.mx' || host === 'portal.alfa.mx' ? marca : null),
    origenPermitido: async (o) => o === 'https://portal.alfa.mx',
  };

  test('GET /marca: pública, cacheable 5 min, 404 y 422', async () => {
    const a = app({}, { cacheMarca });
    const r = await a.request('/api/v1/marca?host=portal.alfa.mx');
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(await r.json()).toMatchObject({ orgId: ORG_ID, nombre: 'Despacho Alfa' });
    expect((await a.request('/api/v1/marca?host=PORTAL.ALFA.MX')).status).toBe(200);
    expect((await a.request('/api/v1/marca?host=otro.mx')).status).toBe(404);
    expect((await a.request('/api/v1/marca?host=<script>')).status).toBe(422);
    const caida = app({}, { cacheMarca: { ...cacheMarca, marca: async () => Promise.reject(new Error('redis')) } });
    expect((await caida.request('/api/v1/marca?host=portal.alfa.mx')).status).toBe(503);
  });

  test('CORS: lista fija + dominios propios verificados; nada de http, "null" ni sufijos', async () => {
    const a = app({}, { cacheMarca });
    const origen = async (o: string) =>
      (await a.request('/api/v1/marca?host=alfa.admcotos.mx', { headers: { Origin: o } })).headers.get(
        'Access-Control-Allow-Origin',
      );
    expect(await origen('https://app.admcotos.mx')).toBe('https://app.admcotos.mx');
    expect(await origen('https://portal.alfa.mx')).toBe('https://portal.alfa.mx');
    expect(await origen('http://portal.alfa.mx')).toBeNull();
    expect(await origen('https://portal.alfa.mx.evil.com')).toBeNull();
    expect(await origen('https://portal.alfa.mx:443/x')).toBeNull();
    expect(await origen('null')).toBeNull();
    const caida = app(
      {},
      { cacheMarca: { ...cacheMarca, origenPermitido: async () => Promise.reject(new Error('redis')) } },
    );
    expect(
      (
        await caida.request('/api/v1/marca?host=alfa.admcotos.mx', { headers: { Origin: 'https://portal.alfa.mx' } })
      ).headers.get('Access-Control-Allow-Origin'),
    ).toBeNull(); // si Redis falla, se niega
  });
});

describe('5.5 partners', () => {
  const fila = {
    id: ID,
    nombre: 'ERP',
    keyPrefix: 'ac_live_AbC1',
    scopes: ['read'],
    ipWhitelist: ['10.0.0.0/24'],
    activo: true,
    createdAt: fecha,
  };

  test('alta (solo owner, IPs obligatorias, idempotente), listado y revocación', async () => {
    let creada = true;
    let owner = true;
    const llamadas: unknown[][] = [];
    const a = app({
      $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
        if (s.join('?').includes('orgs_owner')) return [{ ok: owner }];
        if (!owner) throw pgError('UA403', 'Solo el dueño de la organización crea llaves de partner');
        llamadas.push(v);
        return [{ id: ID, creada }];
      },
      $executeRaw: async (s: TemplateStringsArray) => {
        if (s.join('?').includes('revocar_llave_partner') && !owner) throw pgError('UA404', 'Llave no encontrada');
        return 1;
      },
      partnerApiKey: { findUnique: async () => fila, findMany: async () => [fila] },
    });
    const body = { nombre: 'ERP', ips: ['10.0.0.0/24'] };
    const r = await pedir(a, 'POST', `/orgs/${ORG_ID}/llaves-partner`, body);
    expect(r.status).toBe(201);
    const { llave } = (await r.json()) as { llave: string };
    expect(llave).toMatch(/^ac_live_[0-9A-Za-z]{43}$/);
    expect(llamadas[0]?.[4]).toBe(hashLlave(llave)); // a la BD solo va el hash
    expect(llamadas[0]?.[5]).toBe(llave.slice(0, 12));
    expect((await pedir(a, 'POST', `/orgs/${ORG_ID}/llaves-partner`, { nombre: 'ERP', ips: [] })).status).toBe(422);
    expect(
      (await pedir(a, 'POST', `/orgs/${ORG_ID}/llaves-partner`, { nombre: 'ERP', ips: ['10.0.0.300'] })).status,
    ).toBe(422);
    expect((await pedir(a, 'POST', `/orgs/${ORG_ID}/llaves-partner`, { ...body, scopes: ['admin'] })).status).toBe(422);
    creada = false;
    const re = await pedir(a, 'POST', `/orgs/${ORG_ID}/llaves-partner`, body, {
      'Idempotency-Key': crypto.randomUUID(),
    });
    expect(re.status).toBe(200);
    expect(((await re.json()) as { llave: null }).llave).toBeNull();
    expect(await (await pedir(a, 'GET', `/orgs/${ORG_ID}/llaves-partner`)).json()).toEqual({
      datos: [
        {
          id: ID,
          nombre: 'ERP',
          prefijo: 'ac_live_AbC1',
          scopes: ['read'],
          ips: ['10.0.0.0/24'],
          activo: true,
          createdAt: fecha.toISOString(),
        },
      ],
    });
    expect((await pedir(a, 'POST', `/llaves-partner/${ID}/revocar`)).status).toBe(204);
    expect((await pedir(a, 'GET', '/orgs/no-es-uuid/llaves-partner')).status).toBe(422);
    expect((await pedir(a, 'POST', '/llaves-partner/no-es-uuid/revocar')).status).toBe(422);
    owner = false; // admin del despacho u owner de otro despacho
    expect((await pedir(a, 'POST', `/orgs/${ORG_ID}/llaves-partner`, body)).status).toBe(403);
    expect((await pedir(a, 'GET', `/orgs/${ORG_ID}/llaves-partner`)).status).toBe(403); // ni lista vacía
    expect((await pedir(a, 'POST', `/llaves-partner/${ID}/revocar`)).status).toBe(404);
  });

  test('llave ac_live_: usuario técnico con aal2, solo desde sus IPs, GET sin write, límite por tier', async () => {
    const { llave } = generarLlave('ac_live_');
    let revocada = false;
    let scopes = ['read'];
    const contextos: unknown[][] = [];
    const { limitador, usos } = limitadorContando();
    const a = app(
      {
        $executeRaw: async (_s: TemplateStringsArray, ...v: unknown[]) => {
          contextos.push(v);
          return 1;
        },
        cotoMiembro: undefined,
        coto: { findMany: async () => [] },
      },
      { limitador },
      {
        $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
          if (s.join('?').includes('partner_por_llave')) {
            return v[0] === hashLlave(llave) && !revocada
              ? [{ llave_id: ID, usuario_id: PARTNER_USER, scopes, ips: ['10.0.0.0/24'], tier: 'tier_1' }]
              : [];
          }
          return [{ id: USER_ID }];
        },
      },
    );
    const desde = (ip: string, metodo = 'GET', ruta = `/orgs/${ORG_ID}/llaves-partner`) =>
      pedir(
        a,
        metodo,
        ruta,
        metodo === 'GET' ? undefined : {},
        { Authorization: `Bearer ${llave}` },
        {
          incoming: { socket: { remoteAddress: ip } },
        },
      );
    const ok = await desde('10.0.0.7');
    expect(ok.status).not.toBe(401);
    expect(ok.status).not.toBe(403);
    // El contexto RLS se firma para el usuario técnico con aal2
    expect(String(contextos.at(-1)?.[0])).toMatch(new RegExp(`^${PARTNER_USER}\\.aal2\\.`));
    expect((await desde('::ffff:10.0.0.9')).status).not.toBe(403);
    expect((await desde('10.0.1.7')).status).toBe(403); // fuera de su red
    expect((await desde('10.0.0.7', 'POST', `/cotos/${COTO_ID}/amenidades`)).status).toBe(403); // sin write
    scopes = ['read', 'write'];
    expect((await desde('10.0.0.7', 'POST', `/cotos/${COTO_ID}/amenidades`)).status).toBe(422); // pasa auth; valida el cuerpo
    // tier_1: 60/min por llave (y no cuenta contra el límite por usuario)
    let ultimo = 200;
    for (let i = 0; i < 70 && ultimo !== 429; i++) ultimo = (await desde('10.0.0.7')).status;
    expect(ultimo).toBe(429);
    expect([...usos.keys()].some((k) => k.startsWith('rl:u:'))).toBe(false);
    revocada = true;
    expect((await desde('10.0.0.7')).status).toBe(401);
  });

  test('ipPermitida: exactas, CIDR v4/v6 y nada inválido', () => {
    expect(ipPermitida('10.0.0.7', ['10.0.0.0/24'])).toBe(true);
    expect(ipPermitida('10.0.0.7', ['10.0.0.8'])).toBe(false);
    expect(ipPermitida('2001:db8::5', ['2001:db8::/32'])).toBe(true);
    expect(ipPermitida('local', ['10.0.0.0/8'])).toBe(false);
  });
});
