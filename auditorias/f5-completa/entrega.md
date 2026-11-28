# Entrega: f5-completa

Tarea: Fase 5 completa — accesos, IoT, amenidades, marca blanca, partners, retención y endurecimiento (`plan_fases_backend.md` §9, 5.1 a 5.7)
Ronda: 2
Implementó: Claude Code, por indicación del desarrollador.
Huella base (`base.json`): `2bff089a60c460fefad1f89486357ee50c07b6329dfd97d40a410a837eb83d0f`, el estado de F4 con dictamen APROBADO.

## Qué cambió

### Base de datos

**Migración nueva:** `packages/db/prisma/migrations/20261129000100_accesos_iot_marca/migration.sql`. Las tablas ya existían desde `init` con RLS; esta migración agrega lo de F5.

- **5.1 Pases:**
  - `invitaciones_acceso.clave_idempotencia` (única).
  - Índice único parcial `(coto_id, codigo_numerico) WHERE estado = 'activo'`: un código activo no se repite dentro del coto.
- **5.2 IoT:**
  - `dispositivos_iot`: CHECK de estado y tipo, y `clave_idempotencia`.
  - `app.dispositivo_por_llave(hash)`, `app.registrar_eventos_iot(hash, jsonb)` y `app.lista_blanca_iot(hash)`: DEFINER, solo para `app_service`.
  - `app.registrar_eventos_dispositivo(uuid, jsonb)`: DEFINER, solo para `app_worker` (puente MQTT).
  - Los eventos son idempotentes por `(dispositivo_id, evento_id, fecha_hora)`. Un pase usado offline suma usos, pero solo si es del coto del dispositivo.
- **5.3 Amenidades:**
  - Reglas en `amenidades`: horario, bloque, máximo al mes y estar al corriente, con CHECK, más `clave_idempotencia`.
  - `reservaciones.clave_idempotencia`.
  - `app.reservar_amenidad(...)` es INVOKER, así que la RLS decide la unidad. Lanza `UA422` (horario, bloque, pasado), `UA409` (adeudo, cupo del mes, choque) y `UA404`.
  - El choque lo detecta la restricción de exclusión existente (23P01) y se traduce a `UA409`.
- **5.4 Marca:**
  - `organizaciones.dominio_estado`, `cf_hostname_id` y `dominio_verificado_en`, con CHECK.
  - El trigger `dominio_pendiente` reinicia la verificación cuando cambia `custom_domain`.
  - `app_service` no tiene `GRANT` sobre esas columnas; solo las escribe el worker.
  - `app.marca` se rehízo: un dominio propio solo cuenta si está **verificado**.
- **5.5 Partners:**
  - `partner_api_keys.usuario_id` y `clave_idempotencia`.
  - CHECK de *scopes* (`read`, `write`), lista de IPs obligatoria (1–20) y formato del prefijo.
  - `app.crear_llave_partner(...)`: DEFINER, solo el *owner*, idempotente. Crea un usuario técnico con `org_admin` y un `auth_id` aleatorio, así que ningún JWT resuelve a él.
  - `app.revocar_llave_partner(uuid)` desactiva la llave y la membresía técnica.
  - `app.partner_por_llave(hash)`: DEFINER, solo para `app_service`.
- **5.6 Retención:**
  - `registros_acceso` pasa a ser **particionada por mes**, con PK `(id, fecha_hora)`.
  - La tabla vieja se renombra (con sus índices), se copian las filas dentro de la ventana de 90 días y se elimina.
  - Se recrean políticas (`worker`, `coto_activo`, `sel`, `ins`), `GRANT SELECT, INSERT` y los triggers `mismo_coto` y `solo_insercion` (fila y TRUNCATE).
  - `app.mantener_particiones_acceso()` (DEFINER, solo `app_worker`) crea las particiones del mes de hace 90 días hasta dos meses adelante, con RLS activa y sin `GRANT`. Hace `DROP TABLE` de las particiones vencidas; `DELETE` sigue prohibido.
- **Archivos relacionados:**
  - `packages/db/prisma/schema.prisma`: columnas, `@@id([id, fechaHora])`, los dos `@@unique` de eventos y las relaciones nuevas.
  - `packages/db/test/rls.test.ts`: escenario «F5», que cubre:
    - particiones: solo por la tabla padre, `DROP` por el worker, `DELETE` bloqueado e idempotencia;
    - IoT: llave, lote reenviado, pase de otro coto no consumido, roles de cada función y dispositivo revocado;
    - amenidades: todas las reglas, unidad ajena (RLS), otro coto y adeudo;
    - dominio: solo verificado, `owner` sin permiso sobre el estado, cambio que reinicia;
    - partners: solo el *owner*, sin IPs no hay llave, idempotencia, aislamiento por despacho y revocación.

### Paquetes

- **`packages/iot`** (nuevo):
  - Contratos Zod de eventos y `eventosEnVentana`: hasta 30 días atrás y 5 minutos adelante.
  - `firmarListaBlanca` y `verificarListaBlanca`: Ed25519 sobre los bytes exactos, TTL de 24 h y 5 minutos de tolerancia al reloj del hub.
  - `iniciarPuenteMqtt`: solo `mqtts://`, certificado de cliente, `rejectUnauthorized` y tópicos `coto/<uuid>/<tipo>`.
- **`packages/storage`:** `anclarObjeto` (Object Lock COMPLIANCE con checksum SHA256).
- **`packages/shared`:** cola `continuidad` y las llaves `REDIS_MARCA`, que escribe el worker y lee la API.
- **`packages/security/test`:** rotación completa de `MASTER_KEKS`: recifrar a v2, retirar v1, lo recifrado se sigue leyendo y lo viejo no.

### API

- **Módulos nuevos:**
  - **`accesos`:** `POST/GET /unidades/{id}/pases`, `POST /pases/{id}/revocar` y la caseta: `…/validar`, `…/registros`, `…/salida` y `…/esperados`.
  - **`iot`:** alta, listado y revocación de dispositivos; `POST /iot/eventos` y `GET /iot/lista-blanca` con la llave `ac_dev_`.
  - **`amenidades`:** `POST/GET /cotos/{id}/amenidades`, `PATCH /amenidades/{id}`, `…/reservaciones` (POST/GET), `…/ocupacion` y `POST /reservaciones/{id}/cancelar`.
  - **`marca`:** `GET /marca?host=`.
  - **`partners`:** `POST/GET /orgs/{id}/llaves-partner` y `POST /llaves-partner/{id}/revocar`.
- **Autenticación de partners** (`middleware/auth.ts`):
  - Un *Bearer* `ac_live_…` se resuelve por hash al usuario técnico con `aal2`.
  - Se comprueba la IP contra la lista: exactas o CIDR, v4 o v6, y `::ffff:` se compara como IPv4.
  - Sin el *scope* `write`, solo GET.
  - Límite por llave según el tier: 60, 120, 300 o 1 200 por minuto. El límite por usuario no se le aplica (`rate-limit.ts`).
- **CORS dinámico** (`middleware/security.ts`): además de `CORS_ORIGINS`, acepta los orígenes del SET de dominios verificados en Redis. El origen se normaliza con `URL` y debe ser `https` exacto, sin `"null"` ni sufijos. Si Redis falla, se niega.
- **Configuración y conexión:**
  - `lib/llaves.ts`: llaves base62 de 32 bytes con prefijo; a la BD solo va el SHA-256.
  - `lib/redis.ts`: `cacheMarca`.
  - `env.ts`: `IOT_LISTA_PRIVATE_KEY`.
  - `types.ts`, `main.ts` y `app.ts`: montaje de los módulos. `iot` y `marca` van antes del router de JWT y con límite por IP.
- **Pruebas:**
  - `apps/api/test/f5.test.ts` (11): cada endpoint con caso feliz, 422, otro coto u otro rol, e idempotencia donde crea; además el límite por dispositivo y por tier, la lista firmada y verificada, y CORS.
  - `apps/api/test/e2e/bola.test.ts` (4, contra Postgres real).
  - `apps/api/test/e2e/setup.ts`: S3 falso, para que las rutas de archivos lleguen a la autorización.

### Worker

- **`processors/continuidad.ts`** (cola nueva):
  - `dominios`, cada 5 minutos:
    - registra o consulta en Cloudflare for SaaS;
    - marca `verificado` o `fallido`, solo si el dominio no cambió entretanto;
    - reconstruye de forma atómica (MULTI y RENAME) el HASH de marca y el SET de CORS.
  - `particiones`: cada día.
  - `ancla`: cada día; escribe `audit_chain_head` en S3 con Object Lock.
- **`processors/auditoria.ts`:** `verificarCadena` cada domingo. Recorre `audit_log` por despacho en lotes de 1 000. Una ruptura se registra con el id del registro, nunca con su contenido.
- **`processors/iot.ts`:** el puente MQTT confirma en BD que el dispositivo existe, está activo y es del coto y del tipo del tópico, y llama `app.registrar_eventos_dispositivo`.
- **`env.ts` y `main.ts`:**
  - Colas `continuidad` e `iot`.
  - Variables `BASE_DOMAIN`, `CLOUDFLARE_*`, `S3_ANCLA_BUCKET`, `ANCLA_RETENCION_DIAS` y `MQTT_*`, con sus *refine*.
  - `CLOUDFLARE_ZONE_ID` solo exige un valor no vacío, para que el `.env` de desarrollo (con el ejemplo) no impida arrancar el worker.
- **Pruebas** (`apps/worker/test/f5.test.ts`, 6): Cloudflare y caché atómica, sin dominios el SET se vacía, ancla, cadena íntegra en varios lotes, cadena alterada y otro secreto, puente MQTT y env.

### 5.7 e infraestructura

- **`infra/k6/servidor.ts`:** arnés local con la API real (`app_service`, RLS y Redis), siembra y tokens efímeros.
- **`infra/k6/carga.js`:** carga de 1 000 VU con escenarios de residentes, caseta y administración.
- **`infra/runbooks/`:**
  - `restauracion.md`: PITR trimestral.
  - `rotacion.md`: secreto por secreto, con su prueba.
  - `owasp-api-2023.md`: los 10 riesgos, con su control y evidencia.
- **Otros:**
  - `.env.example`: variables nuevas, comentadas.
  - `plan_fases_backend.md`: F5 en auditoría, con avance y resultado de la 5.7.
  - `package-lock.json`, `apps/api/package.json` y `apps/worker/package.json`: workspace `@admcotos/iot` y `mqtt`.

## Decisiones

- **Una sola tarea** para toda la F5, por decisión del desarrollador.
- **Rutas de pases:** `/unidades/{id}/pases` y `/pases/{id}/revocar`. `/invitaciones/{id}/revocar` ya lo usan las invitaciones de miembros (F1).
- **Partners con `aal2` solo con lista de IPs** (aprobado en el plan). La lista es obligatoria por CHECK y por Zod. Sin `aal2`, las organizaciones con `exigir_mfa` no verían nada.
- **Marca y CORS sin consultar la BD desde la API.** La regla 1 no permite consultas sin tenant, así que el worker usa `app.marca` y escribe en Redis, y la API solo lee. El plan pedía caché de 5 minutos e invalidación al cambiar: el job corre cada 5 minutos.
- **Rutas del hub y resolución de partners fuera de `withTenant`.** Igual que la resolución de usuario y los webhooks: solo llaman funciones DEFINER que reciben el hash de la llave y se acotan al coto o a la organización de esa llave. Lo decide el desarrollador (ver *Pendientes*).
- **Secretos que se muestran una vez** (token del pase, llave `ac_dev_` y `ac_live_`). Un reintento idempotente devuelve 200 con el secreto en `null`, porque en BD solo queda el hash.
- **Registro manual de caseta idempotente** por `(guardia, Idempotency-Key, fechaHora)`. El cliente reenvía la misma hora, y solo se acepta ±5 minutos de ahora para que no se pueda antedatar.
- **`ultimo_uso` de las llaves de partner no se actualiza:** cada UPDATE dispararía la auditoría. Está marcado con `ponytail:`.
- **Migración de `registros_acceso`:** se descartan las filas con más de 90 días, que la LFPDPPP ya obligaba a borrar. En producción todavía no hay datos.

## Cómo probarlo

- `npm run check`
- `npm run test:security`
- `npm run test:e2e -w @admcotos/api` (requiere Docker; usa testcontainers con `postgres:17-alpine`)
- k6, con Docker:
  1. Levanta los contenedores: `docker run -d --name k6pg -e POSTGRES_PASSWORD=<pw> -e POSTGRES_DB=admcotos -p 127.0.0.1:55432:5432 postgres:17-alpine -c max_connections=200` y `docker run -d --name k6redis -p 127.0.0.1:56379:6379 redis:7-alpine`.
  2. Arranca el arnés: `K6_DIRECT_DATABASE_URL=postgresql://postgres:<pw>@127.0.0.1:55432/admcotos node infra/k6/servidor.ts`.
  3. Corre la carga: `docker run --rm -v $TMP/admcotos-k6.json:/datos/admcotos-k6.json:ro -v ./infra/k6:/scripts:ro -e VUS=1000 grafana/k6 run /scripts/carga.js`.

## Verificaciones que corrí

- `npm ci` / `npm install` y `npm run db:generate`: OK.
- `npm run check` con `TURBO_FORCE=true`: exit 0. Biome revisó 197 archivos, sin errores ni avisos; 23/23 tareas.
  - api: 64.
  - worker: 26.
  - db: 21 (20 RLS y benchmark).
  - iot: 5.
  - storage, security y notifications: 3 cada una.
  - payments: 4.
  - cfdi: 2.
  - ai: 3.
  - scripts: 4.
- `npm run test:security`: 20/20.
- `npm audit --omit=dev --audit-level=high`: 0 vulnerabilidades. Las 7 moderadas que aparecen en `npm audit` sin filtro son de dependencias de desarrollo (`glob`, `minimatch`).
- **Migraciones en Postgres 17 real (Docker):** `prisma migrate deploy` aplicó las 6 migraciones, incluida la nueva, dos veces: en testcontainers del E2E y en el arnés de k6.
- **E2E contra Postgres real:** 12/13.
  - `bola.test.ts`: 4/4. Son 49 recursos atacados por `adminA1` y por `propA1`, sin ningún 2xx ni 5xx, y B1 sin cambios; también prueba la rotación de `DB_CTX_SECRET`.
  - `identidad`: en verde.
  - **Falla previa, no de F5:** «ciclo mensual completo cuadrado al centavo» de `finanzas_pagos.test.ts` (F2-F3). El estado de cuenta devuelve `"400"` en lugar de `"400.00"`, porque `Decimal.toString()` del adaptador de Postgres real omite los ceros. Con PGlite y los *fakes* nunca apareció. No lo corregí por estar fuera de alcance (ver *Pendientes*).
- **Cabeceras** (local, arnés de k6): HSTS `max-age=31536000; includeSubDomains; preload`, CSP `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, COOP y CORP `same-origin`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` y `Permissions-Policy` restrictiva. Un origen desconocido no recibe `Access-Control-Allow-Origin`.
- **k6** (1 proceso de API en Windows y Postgres 17 y Redis en Docker Desktop, sin límite de tasa):

  | VU | p95 | errores 5xx | *checks* | peticiones/s |
  | :--- | :--- | :--- | :--- | :--- |
  | 1 000 | 2.45 s ❌ | 409 ❌ | 97.2 % | 447 |
  | 500 | 857 ms | 0 | 99.75 % | 459 |
  | 300 | 238 ms (admin 198, residentes 235, caseta 266) | 0 | 100 % | 385 |

  - Los 409 errores de 1 000 VU son todos «Unable to start a transaction in the given time»: se agota el pool de 20 conexiones de un solo proceso.
  - Postgres queda casi ocioso. El techo, unas 450 peticiones/s, es el de un único proceso de Node.
  - **El criterio de 5.7 no se cumple en local.** Hay que repetirlo en staging con varias réplicas de la API.

## modern-web-guidance

- `validate-origins`: CORS dinámico con `new URL(origin)`, rechazo de `"null"`, igualdad exacta del origen normalizado, solo `https:` y sin `startsWith`/`endsWith`. Probado en `f5.test.ts` con `http:`, sufijo `.evil.com`, puerto o ruta extra y `null`.
- `security`: no se debilitó `middleware/security.ts`; solo se agregó la función de origen. Las cabeceras se verificaron en local.

## Dependencias nuevas

- `mqtt@5.16.1` (última estable, versión exacta, solo en `packages/iot`). Es el cliente MQTT 5 con TLS de cliente para el puente que pide §5.2; la biblioteca estándar de Node no implementa MQTT. Aprobada en el plan.

## Respuesta al dictamen (ronda 1)

- **B1 · pases visibles para la caseta:**
  - `apps/api/src/modules/accesos/service.ts`: `listarPases` exige `unidadId ∈ app.unidades_mias()` o el coto en `app.cotos_admin()`; si no, responde 403. La caseta usa `/caseta/esperados` (solo nombre de pila).
  - Pruebas:
    - `f5.test.ts`: guardia, 403;
    - E2E contra Postgres real (`bola.test.ts`, «Caseta contra Postgres real»): el guardia de A1 recibe 403 y el residente 200.
- **B2 · validar idempotente:**
  - `app.validar_acceso` recibe `p_clave` (Idempotency-Key). Con la misma llave y el mismo guardia en las últimas 24 h, devuelve el resultado registrado sin consumir otro uso ni insertar otro registro; la llave queda en `registros_acceso.evento_id`.
  - Se hizo `DROP` de la firma de 3 argumentos para no dejar una sobrecarga ambigua. Esto ocurre en la migración de F5, que todavía no está en `main`.
  - La ruta `…/caseta/validar` acepta `Idempotency-Key`.
  - Pruebas:
    - `rls.test.ts`: misma llave, mismo resultado, 1 registro, 1 uso; otra llave, rechazo; sin caseta, sin permiso;
    - `f5.test.ts`: la llave llega a la función;
    - E2E contra Postgres real: lo mismo de punta a punta.
- **B3 · pruebas que faltaban** (`f5.test.ts`):
  - 422 de `POST /pases/{id}/revocar`, `GET /cotos/{id}/dispositivos`, `POST /dispositivos/{id}/revocar`, `POST /reservaciones/{id}/cancelar`, `GET /orgs/{id}/llaves-partner` y `POST /llaves-partner/{id}/revocar`;
  - 422 y 404 de `GET /amenidades/{id}/reservaciones`;
  - 422, 403 e idempotencia de `POST …/caseta/salida`;
  - otro rol en `GET /orgs/{id}/llaves-partner`: ahora responde 403 si no es *owner* (antes, 200 con lista vacía).
- **M1:** el techo efectivo de 600/min por IP para llaves de partner queda documentado con `ponytail:` en `middleware/auth.ts`. Subir el límite por IP para llaves `ac_live_` abriría la búsqueda de llaves sin freno.
- **M2:** `partners` ya tiene `schemas.ts`, `service.ts` y `routes.ts`. `marca` tiene `schemas.ts` y `routes.ts`; no lleva `service.ts` porque no consulta la BD.
- **M3:** nueva acción `pases` en `gobernanza` (cada hora): pasa a `expirado` los pases activos con `valido_hasta` vencido. Los permanentes no se tocan.
  - Pruebas:
    - `apps/worker/test/f5.test.ts`;
    - `rls.test.ts` con `app_worker` real: el código vencido se libera para un pase nuevo.
- **M4:** E2E contra Postgres real: un código activo repetido produce `P2002` con el adaptador de Postgres, así que el reintento de la API funciona.
- **M5:** el techo y la salida quedan documentados con `ponytail:` en `processors/auditoria.ts` (cola propia si `audit_log` llega a millones de filas).

**Verificaciones de la ronda 2:**
- `npm run check` con `TURBO_FORCE=true`: exit 0. Biome revisó 201 archivos, sin errores ni avisos; 23/23 tareas.
  - api: 64.
  - worker: 27.
  - db: 21.
  - iot: 5.
  - payments: 4.
  - scripts: 4.
  - ai, security, storage y notifications: 3 cada una.
  - cfdi: 2.
- E2E `bola.test.ts` contra Postgres 17 (testcontainers): 6/6.

## Pendientes y dudas

- **5.7 sin cumplir o fuera del código:**
  - k6 con 1 000 VU no cumple en local (ver arriba); falta repetirlo en staging con réplicas.
  - Pentest externo.
  - Cabeceras en el dominio de producción.
  - Prueba real de PITR según `infra/runbooks/restauracion.md`.
- **Fallo previo de F2-F3:** los montos se devuelven sin dos decimales contra Postgres real (`"400"`). Afecta al contrato `Monto` en JSON. Se recomienda corregirlo en f2-f3, que sigue sin auditar, o en una tarea propia.
- **Consultas fuera de `withTenant`:** rutas del hub IoT y resolución de llaves de partner, con el mismo criterio que la resolución de usuario y los webhooks. Sigue pendiente la decisión de documentar esta excepción en `AGENTS.md` §3 regla 1.
- **Puente MQTT:** el broker (CA, certificados por dispositivo y ACL por tópico) es infraestructura aún no aprovisionada. Dentro de un mismo coto, un certificado podría declarar el `dispositivoId` de otro del mismo tipo; está marcado con `ponytail:`.
- **Rotación de `DB_CTX_SECRET`:** es un corte, porque la BD guarda una sola fila. Para rotar sin interrupción hace falta aceptar dos secretos en `app.uid()`; decidan si se requiere.
- **Hostnames de Cloudflare:** cambiar el dominio deja registrado en Cloudflare el hostname anterior (sin marca ni CORS); está marcado con `ponytail:`.
- **Orden de integración:** F5 se construyó sobre F4 aprobada. f2-f3 sigue sin dictamen.
