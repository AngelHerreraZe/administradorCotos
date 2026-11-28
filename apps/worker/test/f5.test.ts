import type { PrismaClient } from '@admcotos/db';
import { calculateAuditHash } from '@admcotos/security';
import { REDIS_MARCA } from '@admcotos/shared';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { describe, expect, test } from 'vitest';
import { loadEnv } from '../src/env.ts';
import { verificarCadena } from '../src/processors/auditoria.ts';
import { type ClienteCloudflare, procesarContinuidad, sincronizarDominios } from '../src/processors/continuidad.ts';
import { procesarGobernanza } from '../src/processors/gobernanza.ts';
import { registrarDesdeMqtt } from '../src/processors/iot.ts';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const COTO = '33333333-3333-4333-8333-333333333333';
const DISP = '44444444-4444-4444-8444-444444444444';

function capturarLogs() {
  const lineas: string[] = [];
  return { log: pino({ level: 'info' }, { write: (s: string) => lineas.push(s) }), lineas };
}

/** MULTI falso que aplica los comandos al final, como Redis. */
function redisFalso() {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const redis = {
    multi() {
      const cmds: (() => void)[] = [];
      const m = {
        del(...ks: string[]) {
          cmds.push(() => {
            for (const k of ks) {
              hashes.delete(k);
              sets.delete(k);
            }
          });
          return m;
        },
        hset(k: string, f: string, v: string) {
          cmds.push(() => {
            hashes.set(k, (hashes.get(k) ?? new Map()).set(f, v));
          });
          return m;
        },
        sadd(k: string, v: string) {
          cmds.push(() => {
            sets.set(k, (sets.get(k) ?? new Set()).add(v));
          });
          return m;
        },
        rename(a: string, b: string) {
          cmds.push(() => {
            const h = hashes.get(a);
            const s = sets.get(a);
            if (h) hashes.set(b, h);
            else if (s) sets.set(b, s);
            else throw new Error('ERR no such key');
            hashes.delete(a);
            sets.delete(a);
          });
          return m;
        },
        async exec() {
          for (const c of cmds) c();
        },
      };
      return m;
    },
  } as unknown as Pick<Redis, 'multi'>;
  return { redis, hashes, sets };
}

describe('5.4 dominios propios: Cloudflare, estado verificado y caché de marca/CORS', () => {
  test('pendiente → se registra; activo → verificado; caché con subdominio y dominio verificado solamente', async () => {
    const orgs = [
      { id: ORG_A, customDomain: 'portal.alfa.mx', cfHostnameId: null as string | null, dominioEstado: 'pendiente' },
      { id: ORG_B, customDomain: 'beta.mx', cfHostnameId: 'cf-b', dominioEstado: 'pendiente' },
    ];
    const updates: { where: { id: string; customDomain: string }; data: Record<string, unknown> }[] = [];
    const prisma = {
      organizacion: {
        findMany: async () => orgs.filter((o) => o.dominioEstado === 'pendiente'),
        updateMany: async (q: (typeof updates)[number]) => {
          updates.push(q);
          const o = orgs.find((x) => x.id === q.where.id && x.customDomain === q.where.customDomain);
          if (o) Object.assign(o, { cfHostnameId: q.data.cfHostnameId, dominioEstado: q.data.dominioEstado });
          return { count: o ? 1 : 0 };
        },
      },
      $queryRaw: async () => [
        {
          slug: 'alfa',
          dominio: null,
          org_id: ORG_A,
          nombre: 'Alfa',
          logo_url: null,
          color_primario: '#000000',
          color_secundario: null,
          favicon_url: null,
        },
        {
          slug: 'beta',
          dominio: 'beta.mx',
          org_id: ORG_B,
          nombre: 'Beta',
          logo_url: null,
          color_primario: null,
          color_secundario: null,
          favicon_url: null,
        },
      ],
    } as unknown as PrismaClient;
    const creados: string[] = [];
    const cloudflare: ClienteCloudflare = {
      crear: async (h) => {
        creados.push(h);
        return { id: 'cf-a', estado: 'pending' };
      },
      consultar: async (id) => ({ estado: id === 'cf-b' ? 'active' : 'pending' }),
    };
    const { redis, hashes, sets } = redisFalso();
    const { log } = capturarLogs();
    const r = await sincronizarDominios({ prisma, log, redis, baseDomain: 'admcotos.mx', cloudflare });
    expect(creados).toEqual(['portal.alfa.mx']);
    expect(orgs.map((o) => [o.cfHostnameId, o.dominioEstado])).toEqual([
      ['cf-a', 'pendiente'],
      ['cf-b', 'verificado'],
    ]);
    // Solo se actualiza si el dominio sigue siendo el mismo (el owner pudo cambiarlo a media verificación)
    expect(updates.every((u) => u.where.customDomain)).toBe(true);
    expect(r).toEqual({ verificados: 1, hosts: 3 });
    expect([...(hashes.get(REDIS_MARCA.hosts)?.keys() ?? [])].sort()).toEqual([
      'alfa.admcotos.mx',
      'beta.admcotos.mx',
      'beta.mx',
    ]);
    expect(JSON.parse(hashes.get(REDIS_MARCA.hosts)?.get('beta.mx') ?? '{}')).toMatchObject({
      orgId: ORG_B,
      nombre: 'Beta',
    });
    expect([...(sets.get(REDIS_MARCA.cors) ?? [])]).toEqual(['https://beta.mx']);
    expect(hashes.has(`${REDIS_MARCA.hosts}:tmp`)).toBe(false);
  });

  test('sin dominios verificados el SET de CORS se vacía (no queda uno viejo); un error de Cloudflare no detiene el resto', async () => {
    const { redis, sets } = redisFalso();
    await redis.multi().sadd(REDIS_MARCA.cors, 'https://viejo.mx').exec();
    const prisma = {
      organizacion: {
        findMany: async () => [{ id: ORG_A, customDomain: 'x.mx', cfHostnameId: null }],
        updateMany: async () => ({ count: 1 }),
      },
      $queryRaw: async () => [
        {
          slug: 'alfa',
          dominio: null,
          org_id: ORG_A,
          nombre: 'Alfa',
          logo_url: null,
          color_primario: null,
          color_secundario: null,
          favicon_url: null,
        },
      ],
    } as unknown as PrismaClient;
    const { log, lineas } = capturarLogs();
    const cloudflare: ClienteCloudflare = {
      crear: async () => Promise.reject(new Error('Cloudflare respondió 500')),
      consultar: async () => ({ estado: 'active' }),
    };
    expect(await sincronizarDominios({ prisma, log, redis, baseDomain: 'admcotos.mx', cloudflare })).toEqual({
      verificados: 0,
      hosts: 1,
    });
    expect(sets.has(REDIS_MARCA.cors)).toBe(false);
    expect(lineas.join('\n')).toContain('dominio no sincronizado');
    expect(lineas.join('\n')).not.toContain('x.mx'); // el dominio no va al log
  });
});

describe('5.1 expiración de pases (gobernanza)', () => {
  test('solo pasa a expirado los activos con fin vencido; los permanentes (sin fin) no se tocan', async () => {
    const sqls: string[] = [];
    const prisma = {
      $executeRaw: async (s: TemplateStringsArray) => {
        sqls.push(s.join('?'));
        return 3;
      },
    } as unknown as PrismaClient;
    const { log } = capturarLogs();
    expect(await procesarGobernanza(prisma, { accion: 'pases' }, log)).toEqual({ expirados: 3 });
    expect(sqls[0]).toContain("SET estado = 'expirado'");
    expect(sqls[0]).toContain("estado = 'activo' AND valido_hasta IS NOT NULL AND valido_hasta < now()");
  });
});

describe('5.6 particiones y ancla', () => {
  test('particiones por función SQL; ancla con la cabeza de cada despacho y nombre por día', async () => {
    const sqls: string[] = [];
    const anclas: [string, string][] = [];
    const prisma = {
      $queryRaw: async (s: TemplateStringsArray) => {
        sqls.push(s.join('?'));
        return [{ creadas: 1, eliminadas: 2 }];
      },
      auditChainHead: {
        findMany: async () => [
          { orgId: ORG_A, ultimoHash: 'f'.repeat(64), updatedAt: new Date('2026-11-27T10:00:00Z') },
        ],
      },
    } as unknown as PrismaClient;
    const { log } = capturarLogs();
    const deps = {
      prisma,
      log,
      anclar: async (k: string, c: string) => void anclas.push([k, c]),
      ahora: () => new Date('2026-11-28T03:30:00Z'),
    };
    expect(await procesarContinuidad(deps, { accion: 'particiones' })).toEqual({ creadas: 1, eliminadas: 2 });
    expect(sqls[0]).toContain('app.mantener_particiones_acceso()');
    expect(await procesarContinuidad(deps, { accion: 'ancla' })).toEqual({ organizaciones: 1 });
    expect(anclas[0]?.[0]).toBe('anclas/auditoria/2026-11-28.json');
    expect(JSON.parse(anclas[0]?.[1] ?? '{}')).toEqual({
      generadoEn: '2026-11-28T03:30:00.000Z',
      cabezas: [{ orgId: ORG_A, ultimoHash: 'f'.repeat(64), updatedAt: '2026-11-27T10:00:00.000Z' }],
    });
    await expect(procesarContinuidad({ prisma, log }, { accion: 'ancla' })).rejects.toThrow(/sin almacenamiento/);
  });
});

describe('5.6 verificación semanal de la cadena de auditoría', () => {
  const SECRETO = 's'.repeat(32);
  function cadena(n: number) {
    let prev = '0'.repeat(64);
    return Array.from({ length: n }, (_, i) => {
      const base = {
        id: BigInt(i + 1),
        org_id: ORG_A,
        coto_id: null,
        usuario_id: null,
        accion: 'UPDATE',
        recurso_tipo: 'cargos',
        recurso_id: null,
        datos_antes: { b: 1, a: [i] },
        datos_despues: null,
        metadata: null,
        created_at: new Date(Date.UTC(2026, 10, 1, 0, 0, i)),
      };
      const hash = calculateAuditHash(
        {
          orgId: ORG_A,
          cotoId: null,
          usuarioId: null,
          accion: 'UPDATE',
          recursoTipo: 'cargos',
          recursoId: null,
          timestamp: base.created_at.toISOString(),
          datosAntes: { a: [i], b: 1 }, // JSONB reordena llaves: el hash no cambia
          datosDespues: null,
          metadata: null,
        },
        prev,
        SECRETO,
      );
      const fila = { ...base, hash_anterior: prev, hash_integridad: hash };
      prev = hash;
      return fila;
    });
  }
  function prismaCon(filas: ReturnType<typeof cadena>) {
    return {
      $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
        if (s.join('?').includes('audit_chain_head')) return [{ org_id: ORG_A }];
        const cursor = v[1] as bigint;
        return filas.filter((f) => f.id > cursor).slice(0, 1000);
      },
    } as unknown as PrismaClient;
  }

  test('cadena íntegra (varios lotes) y cadena alterada: se reporta el id, nunca el contenido', async () => {
    const { log, lineas } = capturarLogs();
    expect(await verificarCadena(prismaCon(cadena(1500)), SECRETO, log)).toEqual({
      organizaciones: 1,
      registros: 1500,
      rotas: [],
    });

    const alterada = cadena(5);
    (alterada[2] as { datos_antes: unknown }).datos_antes = { b: 999, a: [2] };
    const r = await verificarCadena(prismaCon(alterada), SECRETO, log);
    expect(r.rotas).toEqual([ORG_A]);
    const error = lineas.map((l) => JSON.parse(l)).find((l) => l.msg === 'auditoría: cadena rota');
    expect(error).toMatchObject({ orgId: ORG_A, auditLogId: '3' });
    expect(lineas.join('\n')).not.toContain('999');

    // Con otro secreto, nada valida
    expect((await verificarCadena(prismaCon(cadena(3)), 'x'.repeat(32), log)).rotas).toEqual([ORG_A]);
  });
});

describe('5.2 puente MQTT', () => {
  const evento = {
    eventoId: 'e1',
    fechaHora: new Date().toISOString(),
    tipoMovimiento: 'entrada' as const,
    tipoPersona: 'visitante' as const,
    metodo: 'qr' as const,
    autorizado: true,
  };

  test('solo dispositivos activos de ese coto y tipo; eventos fuera de ventana se rechazan', async () => {
    const lotes: unknown[][] = [];
    let existe = true;
    const prisma = {
      dispositivoIot: {
        findFirst: async (q: { where: Record<string, unknown> }) => {
          expect(q.where).toEqual({ id: DISP, cotoId: COTO, tipo: 'hub', estado: 'activo' });
          return existe ? { id: DISP } : null;
        },
      },
      $queryRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
        expect(s.join('?')).toContain('app.registrar_eventos_dispositivo');
        lotes.push(v);
        return [{ recibidos: 1, nuevos: 1 }];
      },
    } as unknown as PrismaClient;
    const m = { cotoId: COTO, tipo: 'hub', dispositivoId: DISP, eventos: [evento] };
    expect(await registrarDesdeMqtt(prisma, m)).toEqual({ recibidos: 1, nuevos: 1 });
    expect(lotes[0]?.[0]).toBe(DISP);
    await expect(
      registrarDesdeMqtt(prisma, { ...m, eventos: [{ ...evento, fechaHora: '2020-01-01T00:00:00Z' }] }),
    ).rejects.toThrow(/ventana/);
    existe = false;
    await expect(registrarDesdeMqtt(prisma, m)).rejects.toThrow(/no reconocido/);
  });

  test('env: el puente exige mqtts y los tres PEM; continuidad exige BASE_DOMAIN; Cloudflare va completo', () => {
    const base = { WORKER_DATABASE_URL: 'postgresql://app_worker:x@db/app', REDIS_URL: 'redis://localhost:6379' };
    const iot = {
      ...base,
      WORKER_QUEUES: 'iot',
      MQTT_URL: 'mqtts://broker:8883',
      MQTT_CA_PATH: 'ca',
      MQTT_CERT_PATH: 'c',
      MQTT_KEY_PATH: 'k',
    };
    expect(loadEnv(iot).WORKER_QUEUES).toEqual(['iot']);
    expect(() => loadEnv({ ...iot, MQTT_URL: 'mqtt://broker:1883' })).toThrow();
    expect(() => loadEnv({ ...iot, MQTT_KEY_PATH: undefined })).toThrow(/MQTT_URL/);
    expect(() => loadEnv({ ...base, WORKER_QUEUES: 'continuidad' })).toThrow(/BASE_DOMAIN/);
    expect(loadEnv({ ...base, WORKER_QUEUES: 'continuidad', BASE_DOMAIN: 'admcotos.mx' }).ANCLA_RETENCION_DIAS).toBe(
      400,
    );
    expect(() =>
      loadEnv({ ...base, WORKER_QUEUES: 'continuidad', BASE_DOMAIN: 'admcotos.mx', CLOUDFLARE_API_TOKEN: 't' }),
    ).toThrow(/van juntas/);
    expect(() =>
      loadEnv({ ...base, WORKER_QUEUES: 'continuidad', BASE_DOMAIN: 'admcotos.mx', S3_ANCLA_BUCKET: 'b' }),
    ).toThrow(/S3_ANCLA_BUCKET/);
  });
});
