# Rotación de secretos

Cada secreto vive solo en variables de entorno validadas con Zod (`AGENTS.md` §3 regla 10). Rota uno a la vez, en una ventana de bajo tráfico, y anota fecha y responsable.

| Secreto | Dónde | Cómo rota | Prueba |
| :--- | :--- | :--- | :--- |
| `DB_CTX_SECRET` | API, bot y `app_private.ctx_secret` | Corte coordinado (una sola fila en BD) | `apps/api/test/e2e/bola.test.ts` «rotación de DB_CTX_SECRET» |
| `MASTER_KEKS` | Worker `cfdi` | Agregar versión → recifrar → retirar la vieja | `packages/security/test/security.test.ts` «cifrado… y rotación» |
| `AUDIT_LOG_HMAC_SECRET` | Worker `auditoria` | **No se rota** sin romper la cadena: solo ante compromiso (ver abajo) | `apps/worker/test/f5.test.ts` (otro secreto ⇒ cadena rota) |
| Conekta, Stripe, Facturapi, Resend, Gemini | API / workers | Doble llave en el proveedor → cambiar env → revocar la vieja | Cada suite arranca con la nueva (`loadEnv`) |
| `EVOLUTION_API_KEY`, `EVOLUTION_WEBHOOK_APIKEY` | Worker / API | Igual que proveedores; el webhook compara por hash una sola llave | `apps/api/test/comunicacion.test.ts` (401 con la anterior) |
| `IOT_LISTA_PRIVATE_KEY` | API | Nueva llave Ed25519 → publicar la pública a los hubs → cambiar env | `packages/iot/test/iot.test.ts` (otra llave ⇒ rechazo) |
| Llaves `ac_live_` / `ac_dev_` | BD (solo hash) | Crear nueva → actualizar al cliente → revocar la vieja | `apps/api/test/f5.test.ts` (revocada ⇒ 401) |

## DB_CTX_SECRET (corte)

1. Genera el nuevo: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. Escala la API y el bot a 0 réplicas **o** acepta ~1 min de 404 (falla cerrado: sin datos ajenos, lo prueba E2E).
3. Con el rol dueño: `UPDATE app_private.ctx_secret SET secret = decode('<nuevo>', 'hex');`
4. Despliega API y bot con el nuevo `DB_CTX_SECRET` y vuelve a escalar.
5. Verifica `/health/ready` y un `GET /me` real.

## MASTER_KEKS

1. Agrega la versión nueva: `MASTER_KEKS="1:<vieja>,2:<nueva>"` y despliega el worker `cfdi` (cifra con la más alta, descifra ambas).
2. Recifra en segundo plano todo `coto_secretos` con `decryptField` → `encryptField` (queda con versión 2; `keyVersionOf`).
3. Comprueba que no quedan blobs v1: `SELECT count(*) FROM coto_secretos WHERE get_byte(csd_password, 2) = 1;` (byte de versión).
4. Solo entonces retira la v1: `MASTER_KEKS="2:<nueva>"`. **Nunca** retires una versión con datos vivos.

## Llaves de proveedores y Evolution

1. Crea la llave nueva en el panel del proveedor sin revocar la anterior.
2. Cambia la variable en el gestor de secretos y despliega solo el servicio que la usa.
3. Verifica una operación real (cobro de prueba, envío, webhook firmado).
4. Revoca la anterior en el proveedor.

## AUDIT_LOG_HMAC_SECRET (solo ante compromiso)

Cambiarlo invalida la verificación de todo lo ya encadenado. Si se compromete: congela el ancla del día (Object Lock), inicia una cadena nueva por despacho con el secreto nuevo y conserva el secreto viejo fuera de línea para verificar el tramo anterior.
