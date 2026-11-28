// Arnés de carga local (plan §9 5.7). API real: app_service + RLS + contexto firmado + Redis.
// Diferencias con producción, a propósito: tokens firmados con una llave efímera (JWKS local) y
// sin límite de tasa (k6 sale de una sola IP y el limitador se prueba aparte).
// Uso: K6_DIRECT_DATABASE_URL=postgresql://postgres:…@localhost:55432/admcotos K6_REDIS_URL=redis://localhost:56379 \
//      node infra/k6/servidor.ts   → escribe los tokens en $TMP/admcotos-k6.json y escucha en :4100
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRestrictedRole, createPrisma } from '@admcotos/db';
import { serve } from '@hono/node-server';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { pino } from 'pino';
import { z } from 'zod';
import { createApp } from '../../apps/api/src/app.ts';
import { loadEnv } from '../../apps/api/src/env.ts';
import { crearRecursosRedis } from '../../apps/api/src/lib/redis.ts';

const cfg = z
  .object({
    /** Rol dueño de la BD de PRUEBA (contenedor local): migra, siembra y habilita app_service. */
    K6_DIRECT_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    K6_REDIS_URL: z.url({ protocol: /^rediss?$/ }).default('redis://localhost:56379'),
    K6_UNIDADES: z.coerce.number().int().min(1).max(20_000).default(500),
    K6_DATOS: z.string().default(path.join(os.tmpdir(), 'admcotos-k6.json')),
    K6_POOL: z.coerce.number().int().min(1).max(100).default(20),
  })
  .parse(process.env);
const directUrl = cfg.K6_DIRECT_DATABASE_URL;
const redisUrl = cfg.K6_REDIS_URL;
const UNIDADES = cfg.K6_UNIDADES;
const salida = cfg.K6_DATOS;

const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/db');
execFileSync(process.execPath, [createRequire(import.meta.url).resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
  cwd: dbDir,
  env: { ...process.env, DIRECT_DATABASE_URL: directUrl },
  stdio: 'inherit',
});

const ctxHex = crypto.randomBytes(32).toString('hex');
process.env.DB_CTX_SECRET = ctxHex; // withTenant (@admcotos/db) lo lee del entorno, como en main.ts
const cred = crypto.randomBytes(16).toString('hex');
const dueno = createPrisma({ url: directUrl, applicationName: 'k6-preparar', max: 2 });
await dueno.$executeRaw`SELECT set_config('k6.cred', ${cred}, false)`;
await dueno.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE app_service WITH LOGIN PASSWORD %L', current_setting('k6.cred')); END $$`;
await dueno.$executeRaw`INSERT INTO app_private.ctx_secret (id, secret) VALUES (true, ${Buffer.from(ctxHex, 'hex')})
                        ON CONFLICT (id) DO UPDATE SET secret = EXCLUDED.secret`;

const org = crypto.randomUUID();
const coto = crypto.randomUUID();
const admin = { id: crypto.randomUUID(), auth: crypto.randomUUID() };
const guardia = { id: crypto.randomUUID(), auth: crypto.randomUUID() };
// Siembra: 1 despacho, 1 coto, N unidades con su propietario, 3 meses de cargos y un pase activo por unidad.
await dueno.$transaction(
  async (tx) => {
    await tx.$executeRaw`INSERT INTO organizaciones (id, nombre, slug, email_contacto)
                         VALUES (${org}::uuid, 'Carga', ${`carga-${org.slice(0, 8)}`}, 'k6@carga.mx')`;
    await tx.$executeRaw`INSERT INTO cotos (id, org_id, nombre, slug) VALUES (${coto}::uuid, ${org}::uuid, 'Carga', ${`carga-${coto.slice(0, 8)}`})`;
    await tx.$executeRaw`INSERT INTO usuarios (id, auth_id, nombre, apellido_paterno, email) VALUES
      (${admin.id}::uuid, ${admin.auth}::uuid, 'Admin', 'K6', ${`admin-${org}@k6.mx`}),
      (${guardia.id}::uuid, ${guardia.auth}::uuid, 'Guardia', 'K6', ${`guardia-${org}@k6.mx`})`;
    await tx.$executeRaw`INSERT INTO miembros_coto (coto_id, usuario_id, rol) VALUES
      (${coto}::uuid, ${admin.id}::uuid, 'coto_admin'), (${coto}::uuid, ${guardia.id}::uuid, 'guardia')`;
    await tx.$executeRaw`
      WITH u AS (
        INSERT INTO unidades (coto_id, numero, indiviso)
        SELECT ${coto}::uuid, lpad(g::text, 4, '0'), round(1.0 / ${UNIDADES}, 6) FROM generate_series(1, ${UNIDADES}) g
        RETURNING id, numero
      ), p AS (
        INSERT INTO usuarios (auth_id, nombre, apellido_paterno, email)
        SELECT gen_random_uuid(), 'Residente', u.numero, 'r-' || u.id || '@k6.mx' FROM u
        RETURNING id, apellido_paterno AS numero
      )
      INSERT INTO miembros_coto (coto_id, unidad_id, usuario_id, rol)
      SELECT ${coto}::uuid, u.id, p.id, 'residente_propietario' FROM u JOIN p USING (numero)`;
    await tx.$executeRaw`
      WITH c AS (INSERT INTO conceptos_cargo (coto_id, nombre, tipo, monto_default)
                 VALUES (${coto}::uuid, 'Mantenimiento', 'ordinario', 1500) RETURNING id)
      INSERT INTO cargos (coto_id, unidad_id, concepto_id, periodo, monto_original, saldo_pendiente, fecha_vencimiento)
      SELECT ${coto}::uuid, u.id, c.id, to_char(m, 'YYYY-MM'), 1500, 1500, (m + interval '9 days')::date
        FROM unidades u CROSS JOIN c
        CROSS JOIN generate_series(date_trunc('month', now()) - interval '2 months', date_trunc('month', now()), interval '1 month') m
       WHERE u.coto_id = ${coto}::uuid`;
    await tx.$executeRaw`
      INSERT INTO invitaciones_acceso (coto_id, unidad_id, creado_por, nombre_invitado, tipo, token_hash, max_usos)
      SELECT ${coto}::uuid, m.unidad_id, m.usuario_id, 'Visita ' || m.unidad_id, 'frecuente',
             encode(sha256(convert_to('k6-' || m.unidad_id, 'UTF8')), 'hex'), NULL
        FROM miembros_coto m WHERE m.coto_id = ${coto}::uuid AND m.rol = 'residente_propietario'`;
  },
  { timeout: 120_000 },
);
const residentes = await dueno.$queryRaw<{ unidad_id: string; auth_id: string }[]>`
  SELECT m.unidad_id, u.auth_id FROM miembros_coto m JOIN usuarios u ON u.id = m.usuario_id
   WHERE m.coto_id = ${coto}::uuid AND m.rol = 'residente_propietario'`;
await dueno.$disconnect();

const par = await generateKeyPair('ES256');
const jwk = await exportJWK(par.publicKey);
Object.assign(jwk, { kid: 'k6', alg: 'ES256', use: 'sig' });
const ISSUER = 'https://k6.supabase.co/auth/v1';
const firmar = (sub: string, aal: 'aal1' | 'aal2') =>
  new SignJWT({ aal })
    .setProtectedHeader({ alg: 'ES256', kid: 'k6' })
    .setIssuer(ISSUER)
    .setAudience('authenticated')
    .setSubject(sub)
    .setExpirationTime('2h')
    .sign(par.privateKey);

const u = new URL(directUrl);
const serviceUrl = `${u.protocol}//app_service:${cred}@${u.host}${u.pathname}`;
const env = loadEnv({
  NODE_ENV: 'production',
  DATABASE_URL: serviceUrl,
  DB_CTX_SECRET: ctxHex,
  DB_POOL_MAX: String(cfg.K6_POOL),
  SUPABASE_URL: 'https://k6.supabase.co',
  REDIS_URL: redisUrl,
  CORS_ORIGINS: 'https://app.admcotos.mx',
  LOG_LEVEL: 'warn',
});
const log = pino({ level: 'warn' });
const prisma = createPrisma({ url: serviceUrl, applicationName: 'api-k6', max: env.DB_POOL_MAX });
await assertRestrictedRole(prisma);
const redis = crearRecursosRedis(env.REDIS_URL, log);
const app = createApp({
  env,
  prisma,
  log,
  jwks: createLocalJWKSet({ keys: [jwk] }),
  limitador: { async consumir() {} },
  encolarCorreo: redis.encolarCorreo,
  cacheMarca: redis.cacheMarca,
});

writeFileSync(
  salida,
  JSON.stringify({
    cotoId: coto,
    admin: await firmar(admin.auth, 'aal2'),
    guardia: await firmar(guardia.auth, 'aal2'),
    residentes: await Promise.all(
      residentes.map(async (r) => ({
        unidadId: r.unidad_id,
        token: await firmar(r.auth_id, 'aal1'),
        hash: crypto.createHash('sha256').update(`k6-${r.unidad_id}`).digest('hex'),
      })),
    ),
  }),
);
serve({ fetch: app.fetch, port: 4100 }, () =>
  log.warn({ salida, unidades: residentes.length }, 'arnés k6 listo en :4100'),
);
