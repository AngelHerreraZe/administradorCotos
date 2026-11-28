# Dictamen: f5-completa

Veredicto: APROBADO
Huella: 0a547f36a83737fd7a411137b7f8489eb923e42bce200f51fa8ecffc2423f597
Ronda: 2
Fecha: 2026-11-28

Claude Code implementó y auditó esta tarea, por decisión del usuario.

## Verificaciones
| Gate | Resultado |
| :--- | :--- |
| npm ci | ✅ |
| npm run db:generate | ✅ |
| npm run check | ✅ exit 0 (`TURBO_FORCE=true`). Biome: 201 archivos, sin errores ni avisos. 23/23 tareas. 139 pruebas: api 64, worker 27, db 21 (RLS y benchmark), iot 5, payments 4, scripts 4, ai 3, security 3, storage 3, notifications 3, cfdi 2 |
| npm audit --omit=dev --audit-level=high | ✅ 0 vulnerabilidades |
| Migraciones en Postgres real | Pendiente de CI (`migraciones-postgres`). `20261129000100_accesos_iot_marca` es nueva (`A` respecto a `base.json`), así que puede cambiar entre rondas |
| E2E | No es gate. La entrega reporta `bola.test.ts` 6/6 contra Postgres 17; no se tomó como evidencia |

**Comparación con `base.json`:** 56 archivos, todos mencionados en la entrega. Desde el dictamen anterior cambiaron 16 archivos, y todos responden a sus hallazgos. No se edita ninguna migración que ya estuviera en `main`.

**Búsquedas mecánicas:** las mismas coincidencias justificadas de la ronda 1 (`console.log` en comandos de ejemplo de `.env.example` y los *runbooks*, el formato PEM en `env.ts:54`, la etiqueta `csd_password` en `security.test.ts` y el `biome-ignore` previo en `rls.test.ts:31`). No hay coincidencias nuevas.

## Hallazgos

### M1 · MENOR · `packages/db/prisma/migrations/20261129000100_accesos_iot_marca/migration.sql:144-157`
La idempotencia de `app.validar_acceso` es «buscar y luego insertar» sin una llave única que la respalde. El índice `registros_acceso_manual_key` incluye `fecha_hora`, que vale `now()` y por eso es distinta en cada transacción.

Si el reintento llega mientras la primera petición sigue en curso (red móvil lenta), ninguna de las dos ve el registro de la otra. El `FOR UPDATE` serializa el consumo: la segunda responde «Código no válido» y deja un registro denegado.

Los reintentos secuenciales, que son el caso de B2, funcionan y están probados. Basta con un `PERFORM pg_advisory_xact_lock(hashtextextended(v_guardia::text || p_clave, 0))` antes de la búsqueda.

## Ronda anterior
- **B1: resuelto.**
  - `accesos/service.ts:105-108`: exige `app.unidades_mias()` o `app.cotos_admin()`; si no, 403.
  - Probado en `f5.test.ts:230-232` y en el E2E `bola.test.ts:212`.
- **B2: resuelto.**
  - `app.validar_acceso` recibe `p_clave` (`migration.sql:126-200`) y la ruta acepta `Idempotency-Key` (`accesos/routes.ts:83`).
  - `rls.test.ts:1390-1427` prueba que el reintento da el mismo resultado con 1 registro y 1 uso, que otra llave recibe rechazo y que otro usuario no reutiliza la llave.
  - La concurrencia queda como M1.
- **B3: resuelto.** `f5.test.ts` cubre cada caso de la tabla:
  - `:234`, `:361-362`, `:592`, `:718-719`: los 422;
  - `:583-591`: 422 y 404 de reservaciones;
  - `:722`: el 403 de listado de llaves;
  - `:306-311`: 403, 422 e idempotencia de `salida`.
- **M1: resuelto.** El techo efectivo de 600/min por IP está documentado en `middleware/auth.ts:98-102`.
- **M2: resuelto.** `partners` sigue la plantilla. `marca` no tiene `service.ts` porque no toca la BD; se acepta.
- **M3: resuelto.**
  - La acción `pases` de `gobernanza.ts:11-18` corre cada hora.
  - Probado en `worker/test/f5.test.ts:182` y en `rls.test.ts:1429-1450`, con `app_worker` real.
- **M4: resuelto.** `bola.test.ts:233-246` comprueba `P2002` con el adaptador real.
- **M5: resuelto.** Documentado en `processors/auditoria.ts:89-90`.

## Para el usuario
- **5.7 sin cumplir:**
  - k6 con 1 000 VU en local (p95 de 2.45 s y 409 errores 5xx por un solo proceso de API);
  - pentest externo;
  - cabeceras en el dominio de producción;
  - PITR real.

  Este dictamen aprueba el código. Decidan si la F5 se cierra con esto pendiente para staging.
- **Fallo previo de F2-F3:** contra Postgres real, el estado de cuenta devuelve `"400"` en vez de `"400.00"`. Decidan si se corrige en f2-f3 o en una tarea aparte.
- **Consultas fuera de `withTenant`:** las rutas del hub IoT y la resolución de llaves de partner. Falta decidir si se documentan como excepción en `AGENTS.md` §3 regla 1.
- **Llave de partner con `write`:** equivale a `org_admin` en todos los cotos del despacho. Confirmen el alcance.
- **Rotación de `DB_CTX_SECRET`:** sigue siendo un corte.
- **Entorno Windows:** `npm run check` falla en `scripts/huella.test.ts` («Vitest failed to find the current suite») si se ejecuta con la unidad en minúscula (`e:\administradorcotos`). Desde `E:\administradorcotos` pasa. No es un defecto de esta tarea.
