# Revisión OWASP API Security Top 10 (2023)

Estado al cierre de F5 (28 nov 2026). Cada riesgo con su control y la evidencia que lo prueba.

| # | Riesgo | Control | Evidencia |
| :--- | :--- | :--- | :--- |
| API1 | Broken Object Level Authorization (BOLA) | RLS en toda tabla + `withTenant`; el API nunca filtra por su cuenta | `apps/api/test/e2e/bola.test.ts`: 49 recursos de otro coto, personal y residente, contra Postgres real → solo 403/404 y nada cambia; `packages/db/test/rls.test.ts` |
| API2 | Broken Authentication | JWT ES256/RS256 por JWKS; `userId` solo del JWT; MFA (aal2) para staff; llaves de partner/dispositivo solo por SHA-256 | `auth.test.ts`, `f5.test.ts` (llave revocada 401, IP fuera de lista 403) |
| API3 | Broken Object Property Level Authorization | DTO explícitos (nunca la fila); `.strict()` en entradas; `GRANT UPDATE` por columna | `me.test.ts` (email 422), `rls.test.ts` (`telefono_verificado`, `dominio_estado` permission denied); la caseta solo ve nombre de pila |
| API4 | Unrestricted Resource Consumption | Límite por IP, por usuario, por llave de partner (tier) y por dispositivo; paginación ≤ 100; cuerpo ≤ 1 MB; lotes IoT ≤ 500 | `rate-limit.test.ts`, `f5.test.ts` (429 por dispositivo y por tier) |
| API5 | Broken Function Level Authorization | Roles decididos en BD (`app.cotos_*`, `orgs_owner`); funciones DEFINER validan permiso explícito | `rls.test.ts` (crear llave partner solo owner; particiones solo worker) |
| API6 | Unrestricted Access to Sensitive Business Flows | Idempotencia en toda creación; freno a fuerza bruta de códigos de caseta (20/10 min); `max_reservas_mes` | `rls.test.ts` «caseta», «F5 amenidades» |
| API7 | Server Side Request Forgery | La API no hace fetch a URLs del usuario; Cloudflare y Evolution con URL fija de env | Revisión de código: solo `crearClienteCloudflare` (worker) y clientes de proveedores |
| API8 | Security Misconfiguration | Cabeceras (HSTS preload, CSP `default-src 'none'`, COOP/CORP, nosniff, DENY); CORS por lista exacta + dominios verificados; Problem Details sin stack | `security.test.ts`, `f5.test.ts` CORS; verificación local con curl (5.7) |
| API9 | Improper Inventory Management | OpenAPI 3.1 generado de los `createRoute`; `API_DOCS` apagado en producción | `app.test.ts` (`/openapi.json`) |
| API10 | Unsafe Consumption of APIs | Webhooks con firma sobre cuerpo crudo; respuestas de proveedores validadas; errores sin cuerpo del proveedor (PII) | `pagos_cfdi_billing.test.ts`, `comunicacion.test.ts` (Evolution sin número en logs) |

## Pendiente

- Pentest externo antes del primer cliente mayorista (§5.7).
- Verificar las cabeceras en el dominio de producción (securityheaders.com) cuando exista.
- Prueba de carga en un entorno con réplicas de API (ver resultado local en la entrega de `f5-completa`).
