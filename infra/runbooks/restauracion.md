# Restauración de prueba (PITR) — trimestral

Objetivo: demostrar cada trimestre que una copia se restaura a un punto en el tiempo, que la RLS sigue intacta y que la cadena de auditoría no se rompió. Se ejecuta en un proyecto o rama **aislada**, nunca sobre producción.

| Campo | Valor |
| :--- | :--- |
| Frecuencia | Trimestral (enero, abril, julio, octubre) y después de cualquier cambio del proveedor de BD |
| Responsable | Persona de guardia de plataforma + un segundo revisor |
| RPO objetivo | ≤ 5 min (PITR del proveedor) |
| RTO objetivo | ≤ 1 h para la base completa |

## 1. Preparar

1. Elige el instante a restaurar (`T`): uno de hace 24–72 h con actividad real.
2. Anota la cabeza de la cadena de auditoría anclada ese día: `anclas/auditoria/<AAAA-MM-DD>.json` del bucket con Object Lock (`S3_ANCLA_BUCKET`). Es la referencia que la restauración debe reproducir.
3. Crea la base destino desde PITR del proveedor (Supabase: *Database → Backups → Point in time*; Neon: rama desde un LSN/fecha). **Nunca** sobrescribas la base de producción.

## 2. Verificar la restauración

Con el rol dueño sobre la base restaurada:

```sql
-- Migraciones completas y en orden
SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY started_at;

-- RLS activa en toda tabla de negocio (debe devolver 0 filas)
SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity AND relname <> '_prisma_migrations';

-- Roles de la app sin BYPASSRLS
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('app_service', 'app_worker');

-- Particiones de accesos presentes (mes actual ± ventana de 90 días)
SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = 'registros_acceso'::regclass ORDER BY 1;
```

Después, con el código del commit desplegado en ese momento:

```bash
# Suite RLS contra la base restaurada (rol dueño solo para preparar los escenarios)
TEST_DIRECT_DATABASE_URL=<url-restaurada> npm run test:e2e -w @admcotos/api

# Cadena de auditoría completa: worker de auditoría apuntando a la base restaurada
WORKER_QUEUES=auditoria WORKER_DATABASE_URL=<url-app_worker-restaurada> AUDIT_LOG_HMAC_SECRET=<secreto> \
  node -e "import('./apps/worker/src/processors/auditoria.ts').then(async m => { const { createPrisma } = await import('@admcotos/db'); const p = createPrisma({ url: process.env.WORKER_DATABASE_URL }); console.log(await m.verificarCadena(p, process.env.AUDIT_LOG_HMAC_SECRET, console)); await p.\$disconnect(); })"
```

Criterios de éxito:

- [ ] `rotas: []` en la verificación de la cadena.
- [ ] Para cada despacho, `audit_chain_head.ultimo_hash` de la base restaurada **aparece** en `audit_log` y coincide con el ancla del día `T` (o es posterior y la encadena).
- [ ] Las cuatro consultas SQL cumplen lo esperado.
- [ ] La suite E2E pasa completa.
- [ ] Tiempo total dentro del RTO.

## 3. Cerrar

1. Registra en el acta: fecha, `T`, duración, resultado de cada criterio y quién lo ejecutó.
2. Destruye la base restaurada (contiene datos personales; LFPDPPP) y confirma su borrado en el panel del proveedor.
3. Si un criterio falla: incidente P1, sin cerrar el trimestre hasta corregir la causa y repetir la prueba.
