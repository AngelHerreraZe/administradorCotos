import { BlockList, isIP } from 'node:net';
import type { PrismaClient } from '@admcotos/db';
import { AppError, Uuid } from '@admcotos/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { hashLlave } from '../lib/llaves.ts';
import type { AppEnv, LimitadorTasa } from '../types.ts';
import { manejarFallo, resolverIpCliente } from './rate-limit.ts';

export interface OpcionesAuth {
  jwks: JWTVerifyGetKey;
  issuer: string;
  audience: string;
  resolverUsuario: (authId: string) => Promise<string | null>;
  /** Llaves `ac_live_` de partners (§5.5). Sin ellas, solo JWT. */
  resolverPartner?: (hash: string) => Promise<PartnerResuelto | null>;
  limitador?: LimitadorTasa;
}

const MAX_CACHE_USUARIOS = 10_000;
const TTL_CACHE_MS = 60_000;

/**
 * Resuelve auth_id -> usuario_id vía app.usuario_por_auth(uuid) con caché acotada (TTL 60 s).
 * Solo cachea resultados no nulos para que un usuario recién invitado sea visible de inmediato tras aceptar.
 */
export function crearResolvedorUsuario(
  prisma: PrismaClient,
  opts: { ttlMs?: number; ahora?: () => number } = {},
): (authId: string) => Promise<string | null> {
  const ttlMs = opts.ttlMs ?? TTL_CACHE_MS;
  const ahora = opts.ahora ?? (() => Date.now());
  const cache = new Map<string, { id: string; expira: number }>();

  return async (authId: string) => {
    const ts = ahora();
    const enCache = cache.get(authId);
    if (enCache && enCache.expira > ts) return enCache.id;
    if (enCache) cache.delete(authId);

    const [fila] = await prisma.$queryRaw<{ id: string | null }[]>`SELECT app.usuario_por_auth(${authId}::uuid) AS id`;
    const id = fila?.id ?? null;
    if (id) {
      if (cache.size >= MAX_CACHE_USUARIOS) cache.clear();
      cache.set(authId, { id, expira: ts + ttlMs });
    }
    return id;
  };
}

async function verificarJwt(
  c: Context<AppEnv>,
  o: Pick<OpcionesAuth, 'jwks' | 'issuer' | 'audience'>,
): Promise<{ payload: JWTPayload; authId: string; aal: 'aal1' | 'aal2' }> {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    throw new AppError(401, 'no_autenticado', 'Inicia sesión para continuar');
  }
  const { payload } = await jwtVerify(header.slice(7), o.jwks, {
    issuer: o.issuer,
    audience: o.audience,
    algorithms: ['ES256', 'RS256'],
    clockTolerance: 5,
  }).catch(() => {
    throw new AppError(401, 'sesion_invalida', 'Tu sesión venció, vuelve a entrar');
  });

  const sub = Uuid.safeParse(payload.sub);
  if (!sub.success) {
    throw new AppError(401, 'sesion_invalida', 'Tu sesión venció, vuelve a entrar');
  }

  return {
    payload,
    authId: sub.data,
    aal: payload.aal === 'aal2' ? 'aal2' : 'aal1',
  };
}

export interface PartnerResuelto {
  llave_id: string;
  usuario_id: string;
  scopes: string[];
  ips: string[];
  tier: string;
}

/** Llave de partner → usuario técnico (app.partner_por_llave). Sin caché: revocar surte efecto al instante. */
export function crearResolvedorPartner(prisma: PrismaClient) {
  return async (hash: string): Promise<PartnerResuelto | null> => {
    const [fila] = await prisma.$queryRaw<PartnerResuelto[]>`
      SELECT llave_id, usuario_id, scopes, ips, tier FROM app.partner_por_llave(${hash})`;
    return fila ?? null;
  };
}

/**
 * Peticiones por minuto de una llave de partner según el tier de mayoreo del despacho.
 * ponytail: el límite por IP (600/min, antes de autenticar) también aplica: desde una sola IP el máximo
 * efectivo es 600/min (enterprise llega a 1 200 solo repartido en varias IPs de su lista). Subir el de IP
 * para llaves válidas abriría la búsqueda de llaves sin freno; se revisa si un cliente lo necesita.
 */
const LIMITE_PARTNER: Record<string, number> = { tier_1: 60, tier_2: 120, tier_3: 300, enterprise: 1200 };

/** IP exacta o CIDR (IPv4/IPv6). `::ffff:a.b.c.d` se compara como IPv4. */
export function ipPermitida(ip: string, lista: string[]): boolean {
  const normal = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const tipo = isIP(normal);
  if (!tipo) return false;
  const bl = new BlockList();
  for (const e of lista) {
    const [red, prefijo] = e.split('/');
    const t = isIP(red ?? '');
    if (!red || !t) continue;
    if (prefijo === undefined) bl.addAddress(red, t === 6 ? 'ipv6' : 'ipv4');
    else bl.addSubnet(red, Number(prefijo), t === 6 ? 'ipv6' : 'ipv4');
  }
  return bl.check(normal, tipo === 6 ? 'ipv6' : 'ipv4');
}

/**
 * `Authorization: Bearer ac_live_…`: el usuario técnico de la llave entra con aal2 (la llave exige
 * lista de IPs), solo desde sus IPs y, sin el scope `write`, solo con GET. Todo lo demás lo decide RLS.
 */
async function autenticarPartner(
  c: Context<AppEnv>,
  llave: string,
  o: Required<Pick<OpcionesAuth, 'resolverPartner' | 'limitador'>>,
): Promise<void> {
  const p = await o.resolverPartner(hashLlave(llave));
  if (!p) throw new AppError(401, 'llave_invalida', 'Llave de API inválida o revocada');
  if (!ipPermitida(resolverIpCliente(c), p.ips)) {
    throw new AppError(403, 'ip_no_permitida', 'Esta llave no se puede usar desde esta dirección IP');
  }
  if (c.req.method !== 'GET' && !p.scopes.includes('write')) {
    throw new AppError(403, 'scope_insuficiente', 'Esta llave es de solo lectura');
  }
  try {
    await o.limitador.consumir(p.llave_id, LIMITE_PARTNER[p.tier] ?? 60, 60, 'rl:partner');
  } catch (err) {
    manejarFallo(c, err, true);
  }
  c.set('auth', { usuarioId: p.usuario_id, authId: p.usuario_id, aal: 'aal2', partner: true });
}

export function autenticacion(o: OpcionesAuth): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const h = c.req.header('Authorization');
    const bearer = h?.startsWith('Bearer ') ? h.slice(7) : '';
    if (bearer.startsWith('ac_live_') && o.resolverPartner && o.limitador) {
      await autenticarPartner(c, bearer, { resolverPartner: o.resolverPartner, limitador: o.limitador });
      return next();
    }
    const { authId, aal } = await verificarJwt(c, o);
    const usuarioId = await o.resolverUsuario(authId);
    if (!usuarioId) {
      throw new AppError(403, 'sin_cuenta', 'Tu cuenta aún no está activa en ningún coto');
    }
    c.set('auth', { usuarioId, authId, aal });
    await next();
  };
}

/**
 * Middleware exclusivo para aceptar invitaciones antes de que exista fila en `usuarios`.
 * Exige Confirm email habilitado en Supabase Auth: confía únicamente en `payload.email`
 * de nivel superior (nunca en `user_metadata`) y rechaza sesiones anónimas o `email_verified === false`.
 */
export function autenticacionPreRegistro(
  o: Pick<OpcionesAuth, 'jwks' | 'issuer' | 'audience'>,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { payload, authId, aal } = await verificarJwt(c, o);
    const email = typeof payload.email === 'string' ? payload.email.trim() : '';
    if (!email) {
      throw new AppError(403, 'correo_requerido', 'Tu sesión no incluye un correo electrónico');
    }
    if (payload.is_anonymous === true || payload.email_verified === false) {
      throw new AppError(403, 'correo_no_verificado', 'Verifica tu correo electrónico antes de aceptar la invitación');
    }
    c.set('authPre', { authId, aal, email });
    await next();
  };
}
