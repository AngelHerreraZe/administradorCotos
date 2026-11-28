# Dictamen: f4-comunicacion

Veredicto: APROBADO
Huella: 2bff089a60c460fefad1f89486357ee50c07b6329dfd97d40a410a837eb83d0f
Ronda: 3
Fecha: 2026-11-27

Implementó y auditó Claude Code, por decisión del usuario.

## Verificaciones
| Gate | Resultado |
| :--- | :--- |
| npm ci | ✅ |
| npm run db:generate | ✅ |
| npm run check | ✅ Biome: 173 archivos sin errores; 21/21 tareas (`TURBO_FORCE=true`); 115 pruebas (api 53, worker 20, db 20, ai 3, storage 3, payments 4, cfdi 2, security 3, notifications 3, scripts 4) |
| npm audit --omit=dev --audit-level=high | ✅ 0 vulnerabilidades |
| Migraciones en Postgres real | Pendiente de CI (`migraciones-postgres`): `20261128000100_comunicacion` es nueva (`A`) respecto a `base.json` |
| E2E | Pendiente de CI; no hay Docker local |

**Comparación con `base.json`:** 44 archivos, el mismo conjunto de la ronda 2, todos mencionados en la entrega. No se edita ninguna migración existente y `apps/api/src/middleware/security.ts` no cambió.

**Comparación con el `manifiesto.json` de la ronda 2:** solo cambiaron `apps/worker/src/processors/notificaciones.ts` y `apps/worker/test/comunicacion.test.ts`, los dos descritos en la sección «Ronda 3» de la entrega. Los leí completos.

**Búsquedas mecánicas:** sin coincidencias en los archivos de esta ronda. Las del resto de la tarea son las ya justificadas en las rondas 1 y 2.

## Hallazgos

### M1 · MENOR · `apps/worker/src/processors/notificaciones.ts:212`
`lote.filter(conWhatsapp).length` vuelve a calcular lo mismo que `elegibles` (`:174`), que no se ve fuera del `try`. Si se declara junto a `cupoWhatsapp`, el filtro se hace una sola vez. No bloquea.

## Ronda anterior
- **B1:** resuelto.
  - `notificaciones.ts:165`: cada lote reclama siempre `LOTE_NOTIFICACIONES`, así que el correo y la app ya no dependen del cupo de WhatsApp.
  - `:174-179`: el cupo se reserva de forma atómica después de reclamar el lote, y solo por los destinatarios con WhatsApp activo y verificado.
  - `:189`: no se envía más allá de lo reservado.
  - `:206-208`: lo reservado que no se usó, incluidos los envíos fallidos, se devuelve en `finally`.
  - Ya no se difiere nada por el cupo; solo por el horario de silencio (`:134`).
  - Las pruebas lo demuestran (`apps/worker/test/comunicacion.test.ts`):
    - `:188-196`: 500 destinatarios con chip de 15/día → 500 correos hoy, sin diferimientos, 15 WhatsApp, `sinCupoWhatsapp` = 235 y el contador en 15;
    - `:198-209`: `urgente` de noche → 300 correos y 15 WhatsApp;
    - `:211-222`: dos comunicados concurrentes → 500 correos cada uno y exactamente 15 WhatsApp entre los dos.
  - Lo que pasa con los WhatsApp sin cupo (se omiten) quedó decidido, documentado en la entrega, marcado con `ponytail:` y probado, como pedía el criterio.

## Para el usuario
- **WhatsApp sin cupo diario: se omite.** La persona recibe el correo, si lo tiene activo, y ve el comunicado en la app. Quien solo tiene activo WhatsApp no recibe aviso fuera de la app ese día. Para diferirlo al día siguiente haría falta estado por canal en `comunicados_lectura`, o Meta Cloud API para avisos masivos (plan §8). Decidan si lo aceptan así para F4.
- **Dependencia nueva** `@google/genai@3.6.1`: es la última estable, con versión exacta, solo en `packages/ai` y justificada.
- **`app.bot_resolver` no valida permisos con `app.cotos_*`** (regla 6). Por diseño no puede: el bot todavía no tiene usuario. Devuelve solo IDs y exige un teléfono verificado sin ambigüedad. Sigue pendiente de su decisión.
- **Sin implementar, según la entrega:** push (Expo y Web Push), Meta Cloud API, votar por chat y el aviso por correo de SLA vencido. Confirmen que quedan fuera de F4.
- **Orden de auditoría.** F4 se construyó sobre f2-f3 ronda 4, que todavía no tiene dictamen. Conviene cerrar f2-f3 antes de integrar F4.
- **Git Bash en Windows:** `npm run check` falla en `scripts/huella.test.ts` si se lanza tras `cd /e/...`, porque vitest se carga dos veces según el caso de la letra de unidad. Desde PowerShell, o con la ruta `e:\…`, pasa.
