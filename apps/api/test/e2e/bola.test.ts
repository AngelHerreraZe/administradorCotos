// OWASP API Security Top 10 (2023) · API1 BOLA: una petición por recurso contra el objeto de OTRO coto.
// Personal (aal2) y residente del coto A1 atacan objetos de B1: nunca 2xx y nada cambia en B1.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type EscenarioE2E, iniciarEscenarioE2E } from './setup.ts';

let ctx: EscenarioE2E;
const b: Record<string, string> = {};

beforeAll(async () => {
  ctx = await iniciarEscenarioE2E();
  const p = ctx.adminPrisma;
  const uno = async (q: Promise<{ id: string }[]>) => ((await q)[0] as { id: string }).id;
  const propB = ctx.usuarios.propB1.id;
  b.concepto = await uno(p.$queryRaw`
    INSERT INTO conceptos_cargo (coto_id, nombre, tipo, monto_default) VALUES (${ctx.cotoB1}::uuid, 'Cuota', 'ordinario', 900) RETURNING id`);
  b.cargo = await uno(p.$queryRaw`
    INSERT INTO cargos (coto_id, unidad_id, concepto_id, periodo, monto_original, saldo_pendiente, fecha_vencimiento)
    VALUES (${ctx.cotoB1}::uuid, ${ctx.unidadB1}::uuid, ${b.concepto}::uuid, '2026-11', 900, 900, '2026-11-10') RETURNING id`);
  b.pago = await uno(p.$queryRaw`
    INSERT INTO pagos (coto_id, unidad_id, monto, metodo, gateway, estado)
    VALUES (${ctx.cotoB1}::uuid, ${ctx.unidadB1}::uuid, 900, 'transferencia_manual', 'manual', 'en_revision') RETURNING id`);
  b.ticket = await uno(p.$queryRaw`
    INSERT INTO tickets (coto_id, reportado_por, titulo, descripcion) VALUES (${ctx.cotoB1}::uuid, ${propB}::uuid, 'Fuga', 'x') RETURNING id`);
  b.comunicado = await uno(p.$queryRaw`
    INSERT INTO comunicados (coto_id, titulo, cuerpo) VALUES (${ctx.cotoB1}::uuid, 'Aviso', 'x') RETURNING id`);
  b.votacion = await uno(p.$queryRaw`
    INSERT INTO votaciones (coto_id, titulo, fecha_inicio, fecha_fin)
    VALUES (${ctx.cotoB1}::uuid, 'Alberca', now() + interval '1 day', now() + interval '2 days') RETURNING id`);
  b.pase = await uno(p.$queryRaw`
    INSERT INTO invitaciones_acceso (coto_id, unidad_id, creado_por, nombre_invitado, tipo, token_hash)
    VALUES (${ctx.cotoB1}::uuid, ${ctx.unidadB1}::uuid, ${propB}::uuid, 'Beto', 'unico', ${'b'.repeat(64)}) RETURNING id`);
  b.amenidad = await uno(p.$queryRaw`
    INSERT INTO amenidades (coto_id, nombre) VALUES (${ctx.cotoB1}::uuid, 'Alberca B') RETURNING id`);
  b.reservacion = await uno(p.$queryRaw`
    INSERT INTO reservaciones (coto_id, amenidad_id, unidad_id, usuario_id, fecha, hora_inicio, hora_fin)
    VALUES (${ctx.cotoB1}::uuid, ${b.amenidad}::uuid, ${ctx.unidadB1}::uuid, ${propB}::uuid, '2030-01-10', '10:00', '11:00') RETURNING id`);
  b.dispositivo = await uno(p.$queryRaw`
    INSERT INTO dispositivos_iot (coto_id, nombre, tipo, api_key_hash) VALUES (${ctx.cotoB1}::uuid, 'Pluma B', 'hub', ${'c'.repeat(64)}) RETURNING id`);
  b.llave = await uno(p.$queryRaw`
    INSERT INTO partner_api_keys (org_id, nombre, key_prefix, key_hash, scopes, ip_whitelist)
    VALUES (${ctx.orgB}::uuid, 'ERP B', 'ac_live_Bbbb', ${'d'.repeat(64)}, ARRAY['read'], ARRAY['10.0.0.1']) RETURNING id`);
}, 180_000);

afterAll(async () => {
  if (ctx) await ctx.cerrar();
});

/** Una petición por recurso y acción contra objetos de B1. */
function ataques(): [string, string, unknown?][] {
  const C = ctx.cotoB1;
  const U = ctx.unidadB1;
  const ahora = new Date().toISOString();
  return [
    ['GET', `/cotos/${C}`],
    ['PATCH', `/cotos/${C}`, { nombre: 'Hackeado' }],
    ['GET', `/cotos/${C}/unidades`],
    ['GET', `/cotos/${C}/sectores`],
    ['GET', `/cotos/${C}/miembros`],
    ['GET', `/cotos/${C}/conceptos`],
    ['GET', `/cotos/${C}/cargos`],
    ['POST', `/cargos/${b.cargo}/condonar`, { motivo: 'Condonación indebida de prueba' }],
    ['GET', `/unidades/${U}/estado-cuenta`],
    ['GET', `/cotos/${C}/pagos`],
    ['POST', `/pagos/${b.pago}/confirmar`],
    ['GET', `/pagos/${b.pago}/comprobante`],
    ['GET', `/cotos/${C}/egresos`],
    ['GET', `/cotos/${C}/resumen`],
    ['GET', `/cotos/${C}/morosidad`],
    ['GET', `/cotos/${C}/facturacion`],
    ['GET', `/unidades/${U}/metodos-pago`],
    ['GET', `/cotos/${C}/invitaciones`],
    ['GET', `/orgs/${ctx.orgB}`],
    ['GET', `/orgs/${ctx.orgB}/cotos`],
    ['GET', `/cotos/${C}/comunicados`],
    ['POST', `/comunicados/${b.comunicado}/publicar`],
    ['GET', `/cotos/${C}/tickets`],
    ['PATCH', `/tickets/${b.ticket}`, { estado: 'cerrado' }],
    ['GET', `/tickets/${b.ticket}/comentarios`],
    ['POST', `/tickets/${b.ticket}/comentarios`, { comentario: 'intruso' }],
    ['GET', `/cotos/${C}/votaciones`],
    ['POST', `/votaciones/${b.votacion}/abrir`],
    ['GET', `/votaciones/${b.votacion}/resultados`],
    // F5
    ['POST', `/unidades/${U}/pases`, { nombreInvitado: 'Intruso' }],
    ['GET', `/unidades/${U}/pases`],
    ['POST', `/pases/${b.pase}/revocar`],
    ['POST', `/cotos/${C}/caseta/validar`, { tokenHash: 'b'.repeat(64) }],
    ['POST', `/cotos/${C}/caseta/registros`, { tipoPersona: 'visitante', nombre: 'X', fechaHora: ahora }],
    ['POST', `/cotos/${C}/caseta/salida`, { tipoPersona: 'visitante', nombre: 'X', fechaHora: ahora }],
    ['GET', `/cotos/${C}/caseta/esperados?fecha=${ahora.slice(0, 10)}`],
    ['POST', `/cotos/${C}/dispositivos`, { nombre: 'Intruso', tipo: 'hub' }],
    ['GET', `/cotos/${C}/dispositivos`],
    ['POST', `/dispositivos/${b.dispositivo}/revocar`],
    ['POST', `/cotos/${C}/amenidades`, { nombre: 'Intrusa' }],
    ['GET', `/cotos/${C}/amenidades`],
    ['PATCH', `/amenidades/${b.amenidad}`, { activo: false }],
    ['POST', `/amenidades/${b.amenidad}/reservaciones`, { unidadId: U, fecha: '2030-02-10', horaInicio: '10:00' }],
    ['GET', `/amenidades/${b.amenidad}/ocupacion?desde=2030-01-01&hasta=2030-01-31`],
    ['GET', `/amenidades/${b.amenidad}/reservaciones?desde=2030-01-01&hasta=2030-01-31`],
    ['POST', `/reservaciones/${b.reservacion}/cancelar`],
    ['POST', `/orgs/${ctx.orgB}/llaves-partner`, { nombre: 'Intrusa', ips: ['10.0.0.1'] }],
    ['GET', `/orgs/${ctx.orgB}/llaves-partner`],
    ['POST', `/llaves-partner/${b.llave}/revocar`],
  ];
}

describe('BOLA (OWASP API1): nadie de A1 toca objetos de B1', () => {
  for (const [quien, aal] of [
    ['adminA1', 'aal2'],
    ['propA1', 'aal1'],
  ] as const) {
    test(`${quien}: cada recurso de B1 responde 403/404 (nunca 2xx ni 5xx)`, async () => {
      const jwt = await ctx.firmarJwt(ctx.usuarios[quien].authId, { aal });
      const fallas: string[] = [];
      for (const [metodo, ruta, body] of ataques()) {
        const r = await ctx.app.request(`/api/v1${ruta}`, {
          method: metodo,
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': crypto.randomUUID(),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        // GET de listas: 403 (exigirMiembro) o 200 con lista vacía en módulos previos; nunca datos de B1.
        const texto = await r.text();
        const vacia = r.status === 200 && metodo === 'GET' && /"datos":\[\]/.test(texto) && !texto.includes(ctx.cotoB1);
        if (!(r.status === 403 || r.status === 404 || vacia)) fallas.push(`${metodo} ${ruta} → ${r.status}`);
      }
      expect(fallas).toEqual([]);
    });
  }

  test('nada de B1 cambió', async () => {
    const [estado] = await ctx.adminPrisma.$queryRaw<Record<string, unknown>[]>`
      SELECT (SELECT estado FROM invitaciones_acceso WHERE id = ${b.pase}::uuid) AS pase,
             (SELECT estado FROM reservaciones WHERE id = ${b.reservacion}::uuid) AS reservacion,
             (SELECT estado FROM dispositivos_iot WHERE id = ${b.dispositivo}::uuid) AS dispositivo,
             (SELECT activo FROM amenidades WHERE id = ${b.amenidad}::uuid) AS amenidad,
             (SELECT activo FROM partner_api_keys WHERE id = ${b.llave}::uuid) AS llave,
             (SELECT estado FROM tickets WHERE id = ${b.ticket}::uuid) AS ticket,
             (SELECT publicado FROM comunicados WHERE id = ${b.comunicado}::uuid) AS comunicado,
             (SELECT estado FROM votaciones WHERE id = ${b.votacion}::uuid) AS votacion,
             (SELECT estado FROM pagos WHERE id = ${b.pago}::uuid) AS pago,
             (SELECT estado FROM cargos WHERE id = ${b.cargo}::uuid) AS cargo,
             (SELECT nombre FROM cotos WHERE id = ${ctx.cotoB1}::uuid) AS coto,
             (SELECT count(*)::int FROM invitaciones_acceso WHERE coto_id = ${ctx.cotoB1}::uuid) AS pases,
             (SELECT count(*)::int FROM registros_acceso WHERE coto_id = ${ctx.cotoB1}::uuid) AS registros,
             (SELECT count(*)::int FROM dispositivos_iot WHERE coto_id = ${ctx.cotoB1}::uuid) AS dispositivos,
             (SELECT count(*)::int FROM amenidades WHERE coto_id = ${ctx.cotoB1}::uuid) AS amenidades,
             (SELECT count(*)::int FROM partner_api_keys WHERE org_id = ${ctx.orgB}::uuid) AS llaves`;
    expect(estado).toEqual({
      pase: 'activo',
      reservacion: 'confirmada',
      dispositivo: 'activo',
      amenidad: true,
      llave: true,
      ticket: 'abierto',
      comunicado: false,
      votacion: 'borrador',
      pago: 'en_revision',
      cargo: 'pendiente',
      coto: 'Cumbres',
      pases: 1,
      registros: 0,
      dispositivos: 1,
      amenidades: 1,
      llaves: 1,
    });
  });

  test('rotación de DB_CTX_SECRET (corte): el contexto firmado con el secreto anterior deja de valer', async () => {
    const jwt = await ctx.firmarJwt(ctx.usuarios.propA1.authId);
    const leer = () =>
      ctx.app.request(`/api/v1/unidades/${ctx.unidadA1}/pases`, { headers: { Authorization: `Bearer ${jwt}` } });
    expect((await leer()).status).toBe(200);
    const anterior = (
      await ctx.adminPrisma.$queryRaw<{ secret: Buffer }[]>`SELECT secret FROM app_private.ctx_secret`
    )[0]?.secret as Buffer;
    await ctx.adminPrisma.$executeRaw`UPDATE app_private.ctx_secret SET secret = ${crypto.randomBytes(32)}`;
    // La API aún firma con el anterior: la BD ya no reconoce a nadie (falla cerrado: 404, nunca datos ajenos).
    expect([403, 404]).toContain((await leer()).status);
    await ctx.adminPrisma.$executeRaw`UPDATE app_private.ctx_secret SET secret = ${anterior}`;
    expect((await leer()).status).toBe(200);
  });
});

describe('Caseta contra Postgres real: privacidad del guardia, validación idempotente y códigos únicos', () => {
  test('el guardia no lista pases; un reintento con la misma llave no consume otro uso', async () => {
    const guardia = { id: crypto.randomUUID(), authId: crypto.randomUUID() };
    await ctx.adminPrisma.$executeRaw`
      INSERT INTO usuarios (id, auth_id, nombre, apellido_paterno, email)
      VALUES (${guardia.id}::uuid, ${guardia.authId}::uuid, 'Guardia', 'E2E', ${`guardia-${guardia.id}@alfa.mx`})`;
    await ctx.adminPrisma.$executeRaw`
      INSERT INTO miembros_coto (coto_id, usuario_id, rol) VALUES (${ctx.cotoA1}::uuid, ${guardia.id}::uuid, 'guardia')`;
    const jwtGuardia = await ctx.firmarJwt(guardia.authId, { aal: 'aal2' });
    const jwtProp = await ctx.firmarJwt(ctx.usuarios.propA1.authId);
    const pedir = (jwt: string, metodo: string, ruta: string, body?: unknown, extra: Record<string, string> = {}) =>
      ctx.app.request(`/api/v1${ruta}`, {
        method: metodo,
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', ...extra },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const creado = await pedir(jwtProp, 'POST', `/unidades/${ctx.unidadA1}/pases`, {
      nombreInvitado: 'Rosa Díaz Luna',
    });
    expect(creado.status).toBe(201);
    const { token } = (await creado.json()) as { token: string };

    // B1: la RLS deja ver la unidad a la caseta, pero el listado con apellidos y códigos es solo de la unidad
    expect((await pedir(jwtGuardia, 'GET', `/unidades/${ctx.unidadA1}/pases`)).status).toBe(403);
    expect((await pedir(jwtProp, 'GET', `/unidades/${ctx.unidadA1}/pases`)).status).toBe(200);

    // B2: validar dos veces con la misma llave (pase de un uso)
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const llave = crypto.randomUUID();
    const validar = async (k: string) =>
      (
        await pedir(jwtGuardia, 'POST', `/cotos/${ctx.cotoA1}/caseta/validar`, { tokenHash }, { 'Idempotency-Key': k })
      ).json();
    const primera = await validar(llave);
    expect(primera).toEqual({ autorizado: true, motivo: 'Adelante', invitado: 'Rosa', unidad: '101' });
    expect(await validar(llave)).toEqual(primera);
    const [conteo] = await ctx.adminPrisma.$queryRaw<{ n: number; usos: number }[]>`
      SELECT (SELECT count(*)::int FROM registros_acceso WHERE evento_id = ${llave}) AS n,
             (SELECT usos_actuales FROM invitaciones_acceso WHERE token_hash = ${tokenHash}) AS usos`;
    expect(conteo).toEqual({ n: 1, usos: 1 });
    expect(((await validar(crypto.randomUUID())) as { autorizado: boolean }).autorizado).toBe(false);
  });

  test('un código activo repetido en el coto produce P2002 con el adaptador real (la API reintenta)', async () => {
    const base = {
      cotoId: ctx.cotoA1,
      unidadId: ctx.unidadA1,
      creadoPor: ctx.usuarios.propA1.id,
      nombreInvitado: 'Código',
      tipo: 'temporal',
      codigoNumerico: '424242',
      validoHasta: new Date(Date.now() + 86_400_000),
    };
    await ctx.adminPrisma.invitacionAcceso.create({ data: { ...base, tokenHash: 'e'.repeat(64) } });
    await expect(
      ctx.adminPrisma.invitacionAcceso.create({ data: { ...base, tokenHash: 'f'.repeat(64) } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});
