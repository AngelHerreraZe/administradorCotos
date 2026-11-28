-- Fase 5 — Accesos, IoT, amenidades, marca blanca, partners y retención (plan_fases_backend.md §9).

-- ─── 5.1 Pases de visita ───
ALTER TABLE invitaciones_acceso ADD COLUMN clave_idempotencia varchar(100);
CREATE UNIQUE INDEX invitaciones_acceso_clave_idempotencia_key ON invitaciones_acceso (clave_idempotencia);
-- Un código activo no se repite dentro del coto (la API reintenta con otro número).
CREATE UNIQUE INDEX invitaciones_acceso_codigo_activo_key ON invitaciones_acceso (coto_id, codigo_numerico)
  WHERE estado = 'activo' AND codigo_numerico IS NOT NULL;

-- ─── 5.2 Dispositivos IoT ───
ALTER TABLE dispositivos_iot
  ADD COLUMN clave_idempotencia varchar(100),
  ADD CONSTRAINT dispositivos_iot_ck CHECK (
        estado IN ('activo', 'revocado')
    AND tipo IN ('lector_qr', 'antena_rfid', 'camara_lpr', 'pluma_vehicular', 'hub'));
CREATE UNIQUE INDEX dispositivos_iot_clave_idempotencia_key ON dispositivos_iot (clave_idempotencia);

-- ─── 5.6 registros_acceso particionada por mes (LFPDPPP: se borra por partición, nunca con DELETE) ───
-- La tabla vieja se renombra (con sus índices, para liberar los nombres), se copia lo que
-- está dentro de la ventana de retención y se elimina. Lo anterior a 90 días ya debía borrarse.
ALTER TABLE registros_acceso RENAME TO registros_acceso_previo;
ALTER INDEX registros_acceso_pkey RENAME TO registros_acceso_previo_pkey;
ALTER INDEX registros_acceso_coto_id_fecha_hora_idx RENAME TO registros_acceso_previo_coto_idx;
ALTER INDEX registros_acceso_unidad_destino_fecha_hora_idx RENAME TO registros_acceso_previo_unidad_idx;

CREATE TABLE registros_acceso (
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  coto_id         uuid        NOT NULL REFERENCES cotos(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  invitacion_id   uuid        REFERENCES invitaciones_acceso(id) ON DELETE SET NULL ON UPDATE CASCADE,
  unidad_destino  uuid        REFERENCES unidades(id) ON DELETE SET NULL ON UPDATE CASCADE,
  guardia_id      uuid        REFERENCES usuarios(id) ON DELETE SET NULL ON UPDATE CASCADE,
  dispositivo_id  uuid        REFERENCES dispositivos_iot(id) ON DELETE SET NULL ON UPDATE CASCADE,
  evento_id       varchar(100),
  tipo_persona    varchar(20) NOT NULL,
  nombre          varchar(200),
  placa           varchar(15),
  metodo          varchar(20),
  tipo_movimiento varchar(10) NOT NULL DEFAULT 'entrada',
  autorizado      boolean     NOT NULL,
  fecha_hora      timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at      timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT registros_acceso_pkey PRIMARY KEY (id, fecha_hora),
  CONSTRAINT registros_acceso_ck CHECK (
        tipo_movimiento IN ('entrada','salida')
    AND tipo_persona IN ('residente','visitante','proveedor','paqueteria','emergencia','desconocido')
    AND (metodo IS NULL OR metodo IN ('qr','codigo','rfid','lpr','manual'))
    AND (evento_id IS NULL OR dispositivo_id IS NOT NULL OR guardia_id IS NOT NULL))
) PARTITION BY RANGE (fecha_hora);
CREATE INDEX registros_acceso_coto_id_fecha_hora_idx ON registros_acceso (coto_id, fecha_hora);
CREATE INDEX registros_acceso_unidad_destino_fecha_hora_idx ON registros_acceso (unidad_destino, fecha_hora);
CREATE INDEX registros_acceso_invitacion_idx ON registros_acceso (invitacion_id) WHERE invitacion_id IS NOT NULL;
-- Lote offline: un evento por dispositivo se registra una vez (el hub reenvía la misma fecha_hora).
CREATE UNIQUE INDEX registros_acceso_evento_key ON registros_acceso (dispositivo_id, evento_id, fecha_hora);
-- Entrada manual en caseta: el cliente reenvía la misma Idempotency-Key (evento_id) y la misma fecha_hora.
CREATE UNIQUE INDEX registros_acceso_manual_key ON registros_acceso (guardia_id, evento_id, fecha_hora);

-- Crea las particiones del mes de hace 90 días hasta 2 meses adelante y elimina las que quedaron
-- completas fuera de la ventana de 90 días. Solo el worker (job diario) la ejecuta.
CREATE FUNCTION app.mantener_particiones_acceso()
RETURNS TABLE (creadas integer, eliminadas integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_mes date := date_trunc('month', now() - interval '90 days')::date;
  v_fin date := (date_trunc('month', now()) + interval '3 months')::date;
  v_nombre text;
  v_creadas integer := 0;
  v_eliminadas integer := 0;
  r record;
BEGIN
  WHILE v_mes < v_fin LOOP
    v_nombre := 'registros_acceso_' || to_char(v_mes, 'YYYYMM');
    IF to_regclass('public.' || v_nombre) IS NULL THEN
      EXECUTE format('CREATE TABLE public.%I PARTITION OF public.registros_acceso FOR VALUES FROM (%L) TO (%L)',
                     v_nombre, v_mes, (v_mes + interval '1 month')::date);
      -- Sin GRANT ni políticas: solo se llega a los datos por la tabla padre (y su RLS).
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_nombre);
      v_creadas := v_creadas + 1;
    END IF;
    v_mes := (v_mes + interval '1 month')::date;
  END LOOP;

  FOR r IN
    SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'public.registros_acceso'::regclass
       AND c.relname ~ '^registros_acceso_[0-9]{6}$'
       AND (to_date(right(c.relname, 6), 'YYYYMM') + interval '1 month') <= now() - interval '90 days'
  LOOP
    EXECUTE format('DROP TABLE public.%I', r.relname);
    v_eliminadas := v_eliminadas + 1;
  END LOOP;
  RETURN QUERY SELECT v_creadas, v_eliminadas;
END $$;

SELECT * FROM app.mantener_particiones_acceso();

INSERT INTO registros_acceso (id, coto_id, invitacion_id, unidad_destino, guardia_id, tipo_persona, nombre, placa,
                              metodo, tipo_movimiento, autorizado, fecha_hora, created_at)
SELECT id, coto_id, invitacion_id, unidad_destino, guardia_id, tipo_persona, nombre, placa,
       metodo, tipo_movimiento, autorizado, fecha_hora, created_at
  FROM registros_acceso_previo
 WHERE fecha_hora >= date_trunc('month', now() - interval '90 days')
   AND fecha_hora < date_trunc('month', now()) + interval '3 months';
DROP TABLE registros_acceso_previo;

ALTER TABLE registros_acceso ENABLE ROW LEVEL SECURITY;
CREATE POLICY worker ON registros_acceso TO app_worker USING (true) WITH CHECK (true);
CREATE POLICY coto_activo ON registros_acceso AS RESTRICTIVE TO app_service
  USING ((SELECT app.coto_activo()) IS NULL OR coto_id = (SELECT app.coto_activo()));
CREATE POLICY sel ON registros_acceso FOR SELECT TO app_service
  USING (coto_id = ANY ((SELECT app.cotos_guardia())::uuid[]) OR unidad_destino = ANY ((SELECT app.unidades_mias())::uuid[]));
CREATE POLICY ins ON registros_acceso FOR INSERT TO app_service
  WITH CHECK (coto_id = ANY ((SELECT app.cotos_guardia())::uuid[]) AND guardia_id = (SELECT app.uid()));
GRANT SELECT, INSERT ON registros_acceso TO app_service, app_worker;
CREATE TRIGGER mismo_coto BEFORE INSERT OR UPDATE OF coto_id, invitacion_id, unidad_destino, dispositivo_id ON registros_acceso
  FOR EACH ROW EXECUTE FUNCTION app.tg_mismo_coto('invitacion_id', 'invitaciones_acceso', 'unidad_destino', 'unidades',
                                                  'dispositivo_id', 'dispositivos_iot');
CREATE TRIGGER solo_insercion BEFORE UPDATE OR DELETE ON registros_acceso
  FOR EACH ROW EXECUTE FUNCTION app.tg_solo_insercion();
CREATE TRIGGER solo_insercion_truncate BEFORE TRUNCATE ON registros_acceso
  FOR EACH STATEMENT EXECUTE FUNCTION app.tg_solo_insercion();

-- Caseta idempotente: con `p_clave` (Idempotency-Key del cliente), un reintento devuelve el resultado
-- ya registrado sin consumir otro uso ni dejar otro registro. Misma lógica que la versión de identidad.
DROP FUNCTION app.validar_acceso(uuid, text, text);
CREATE FUNCTION app.validar_acceso(p_coto uuid, p_token_hash text DEFAULT NULL, p_codigo text DEFAULT NULL,
                                   p_clave text DEFAULT NULL)
RETURNS TABLE (autorizado boolean, motivo text, invitado text, unidad text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_guardia uuid := app.uid();
  v_metodo text := CASE WHEN p_token_hash IS NOT NULL THEN 'qr' ELSE 'codigo' END;
  v_inv invitaciones_acceso%ROWTYPE;
  v_ok boolean;
  v_previo registros_acceso%ROWTYPE;
BEGIN
  IF v_guardia IS NULL OR NOT (p_coto = ANY (app.cotos_guardia())) THEN
    RAISE EXCEPTION 'Sin permiso de caseta en este coto' USING ERRCODE = 'UA403';
  END IF;
  IF p_token_hash IS NULL AND p_codigo IS NULL THEN
    RAISE EXCEPTION 'Falta el QR o el código' USING ERRCODE = 'UA422';
  END IF;
  IF p_clave IS NOT NULL THEN
    SELECT r.* INTO v_previo FROM registros_acceso r
     WHERE r.guardia_id = v_guardia AND r.evento_id = p_clave AND r.coto_id = p_coto
       AND r.fecha_hora > now() - interval '1 day'
     LIMIT 1;
    IF FOUND THEN
      RETURN QUERY
      SELECT v_previo.autorizado,
             CASE WHEN v_previo.autorizado THEN 'Adelante' ELSE 'Código no válido o vencido' END,
             split_part(v_previo.nombre, ' ', 1),
             (SELECT u.numero::text FROM unidades u WHERE u.id = v_previo.unidad_destino);
      RETURN;
    END IF;
  END IF;
  IF v_metodo = 'codigo' AND (SELECT count(*) FROM registros_acceso r
       WHERE r.coto_id = p_coto AND r.metodo = 'codigo' AND NOT r.autorizado
         AND r.fecha_hora > now() - interval '10 minutes') >= 20 THEN
    RETURN QUERY SELECT false, 'Demasiados códigos incorrectos. Espera 10 minutos o llama al residente.'::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_metodo = 'qr' THEN
    SELECT i.* INTO v_inv FROM invitaciones_acceso i
     WHERE i.token_hash = p_token_hash AND i.coto_id = p_coto AND i.estado = 'activo'
       AND now() >= i.valido_desde AND (i.valido_hasta IS NULL OR now() < i.valido_hasta)
       AND (i.max_usos IS NULL OR i.usos_actuales < i.max_usos)
     FOR UPDATE;
  ELSE
    SELECT i.* INTO v_inv FROM invitaciones_acceso i
     WHERE i.coto_id = p_coto AND i.codigo_numerico = p_codigo AND i.estado = 'activo'
       AND now() >= i.valido_desde AND now() < i.valido_hasta
       AND (i.max_usos IS NULL OR i.usos_actuales < i.max_usos)
     ORDER BY i.created_at DESC LIMIT 1
     FOR UPDATE;
  END IF;
  v_ok := FOUND;

  IF v_ok THEN
    UPDATE invitaciones_acceso
       SET usos_actuales = usos_actuales + 1,
           estado = CASE WHEN max_usos IS NOT NULL AND usos_actuales + 1 >= max_usos THEN 'usado' ELSE estado END
     WHERE id = v_inv.id;
  END IF;

  INSERT INTO registros_acceso (coto_id, invitacion_id, unidad_destino, guardia_id, evento_id, tipo_persona, nombre,
                                metodo, tipo_movimiento, autorizado)
  VALUES (p_coto, v_inv.id, v_inv.unidad_id, v_guardia, p_clave, 'visitante', v_inv.nombre_invitado, v_metodo,
          'entrada', v_ok);

  RETURN QUERY
  SELECT v_ok,
         CASE WHEN v_ok THEN 'Adelante' ELSE 'Código no válido o vencido' END,
         split_part(v_inv.nombre_invitado, ' ', 1),
         (SELECT u.numero::text FROM unidades u WHERE u.id = v_inv.unidad_id);
END $$;
REVOKE EXECUTE ON FUNCTION app.validar_acceso(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.validar_acceso(uuid, text, text, text) TO app_service, app_worker;

-- Dispositivo por su llave (`ac_dev_…`, se guarda solo el SHA-256). Sin JWT: la llave es la identidad.
CREATE FUNCTION app.dispositivo_por_llave(p_hash text)
RETURNS TABLE (dispositivo_id uuid, coto_id uuid, tipo text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT d.id, d.coto_id, d.tipo::text
    FROM dispositivos_iot d
   WHERE d.api_key_hash = p_hash AND d.estado = 'activo'
$$;

-- Núcleo: registra un lote de eventos de un dispositivo ya autenticado (API por llave o puente MQTT
-- con mTLS). Idempotente por (dispositivo, evento_id, fecha_hora); un pase usado offline suma usos.
CREATE FUNCTION app.registrar_eventos_dispositivo(p_dispositivo uuid, p_eventos jsonb)
RETURNS TABLE (recibidos integer, nuevos integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_coto uuid;
BEGIN
  SELECT d.coto_id INTO v_coto FROM dispositivos_iot d WHERE d.id = p_dispositivo AND d.estado = 'activo';
  IF v_coto IS NULL THEN
    RAISE EXCEPTION 'Dispositivo no autorizado' USING ERRCODE = 'UA403';
  END IF;
  IF jsonb_typeof(p_eventos) <> 'array' OR jsonb_array_length(p_eventos) > 500 THEN
    RAISE EXCEPTION 'Lote de eventos inválido (máximo 500)' USING ERRCODE = 'UA422';
  END IF;
  RETURN QUERY
  WITH e AS (
    SELECT x.* FROM jsonb_to_recordset(p_eventos) AS x(
      evento_id text, fecha_hora timestamptz, tipo_movimiento text, tipo_persona text,
      metodo text, autorizado boolean, placa text, token_hash text)
  ), ins AS (
    INSERT INTO registros_acceso (coto_id, dispositivo_id, evento_id, invitacion_id, unidad_destino, tipo_persona,
                                  placa, metodo, tipo_movimiento, autorizado, fecha_hora)
    SELECT v_coto, p_dispositivo, e.evento_id, i.id, i.unidad_id, e.tipo_persona, e.placa, e.metodo,
           e.tipo_movimiento, e.autorizado, e.fecha_hora
      FROM e
      LEFT JOIN invitaciones_acceso i ON i.token_hash = e.token_hash AND i.coto_id = v_coto
    ON CONFLICT (dispositivo_id, evento_id, fecha_hora) DO NOTHING
    RETURNING invitacion_id, autorizado
  ), usos AS (
    UPDATE invitaciones_acceso i
       SET usos_actuales = i.usos_actuales + u.n,
           estado = CASE WHEN i.max_usos IS NOT NULL AND i.usos_actuales + u.n >= i.max_usos THEN 'usado' ELSE i.estado END
      FROM (SELECT ins.invitacion_id, count(*)::int AS n FROM ins
             WHERE ins.autorizado AND ins.invitacion_id IS NOT NULL GROUP BY 1) u
     WHERE i.id = u.invitacion_id
    RETURNING 1
  )
  SELECT jsonb_array_length(p_eventos), (SELECT count(*)::int FROM ins);
END $$;

-- Para la API (app_service): la llave del dispositivo es la credencial.
CREATE FUNCTION app.registrar_eventos_iot(p_hash text, p_eventos jsonb)
RETURNS TABLE (recibidos integer, nuevos integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_dispositivo uuid;
BEGIN
  SELECT d.dispositivo_id INTO v_dispositivo FROM app.dispositivo_por_llave(p_hash) d;
  IF v_dispositivo IS NULL THEN
    RAISE EXCEPTION 'Dispositivo no autorizado' USING ERRCODE = 'UA403';
  END IF;
  RETURN QUERY SELECT * FROM app.registrar_eventos_dispositivo(v_dispositivo, p_eventos);
END $$;

-- Lista blanca para validar offline: pases del coto vigentes en las próximas 24 h (la API la firma).
-- ponytail: el código de 6 dígitos viaja en claro al hub (1M combinaciones: un hash no lo protegería).
CREATE FUNCTION app.lista_blanca_iot(p_hash text)
RETURNS TABLE (token_hash text, codigo text, valido_desde timestamptz, valido_hasta timestamptz, usos_restantes integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT i.token_hash::text, i.codigo_numerico::text, i.valido_desde, i.valido_hasta,
         CASE WHEN i.max_usos IS NULL THEN NULL ELSE i.max_usos - i.usos_actuales END
    FROM app.dispositivo_por_llave(p_hash) d
    JOIN invitaciones_acceso i ON i.coto_id = d.coto_id
   WHERE i.estado = 'activo'
     AND i.valido_desde <= now() + interval '24 hours'
     AND (i.valido_hasta IS NULL OR i.valido_hasta > now())
     AND (i.max_usos IS NULL OR i.usos_actuales < i.max_usos)
   ORDER BY i.valido_desde
   LIMIT 5000
$$;

-- ─── 5.3 Amenidades: reglas y reservación validada en SQL ───
ALTER TABLE amenidades
  ADD COLUMN hora_apertura time NOT NULL DEFAULT '08:00',
  ADD COLUMN hora_cierre time NOT NULL DEFAULT '22:00',
  ADD COLUMN duracion_bloque_min integer NOT NULL DEFAULT 60,
  ADD COLUMN max_reservas_mes integer,
  ADD COLUMN requiere_al_corriente boolean NOT NULL DEFAULT true,
  ADD COLUMN clave_idempotencia varchar(100),
  ADD CONSTRAINT amenidades_reglas_ck CHECK (
        hora_cierre > hora_apertura
    AND duracion_bloque_min BETWEEN 15 AND 720
    AND (max_reservas_mes IS NULL OR max_reservas_mes > 0));
CREATE UNIQUE INDEX amenidades_clave_idempotencia_key ON amenidades (clave_idempotencia);
ALTER TABLE reservaciones ADD COLUMN clave_idempotencia varchar(100);
CREATE UNIQUE INDEX reservaciones_clave_idempotencia_key ON reservaciones (clave_idempotencia);

-- INVOKER: la RLS decide quién reserva para qué unidad; aquí solo las reglas de la amenidad.
CREATE FUNCTION app.reservar_amenidad(p_amenidad uuid, p_unidad uuid, p_fecha date, p_hora_inicio time,
                                      p_bloques integer, p_clave text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  a amenidades%ROWTYPE;
  v_zona text;
  v_fin time;
  v_id uuid;
BEGIN
  IF p_clave IS NOT NULL THEN
    SELECT r.id INTO v_id FROM reservaciones r WHERE r.clave_idempotencia = p_clave;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;
  SELECT * INTO a FROM amenidades WHERE id = p_amenidad AND activo;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Amenidad no encontrada' USING ERRCODE = 'UA404';
  END IF;
  IF p_bloques IS NULL OR p_bloques < 1 OR p_bloques > 12 THEN
    RAISE EXCEPTION 'Número de bloques inválido' USING ERRCODE = 'UA422';
  END IF;
  v_fin := p_hora_inicio + make_interval(mins => a.duracion_bloque_min * p_bloques);
  IF p_hora_inicio < a.hora_apertura OR v_fin > a.hora_cierre OR v_fin <= p_hora_inicio THEN
    RAISE EXCEPTION 'Fuera del horario de la amenidad (% a %)', a.hora_apertura, a.hora_cierre USING ERRCODE = 'UA422';
  END IF;
  IF (extract(epoch FROM p_hora_inicio - a.hora_apertura)::int / 60) % a.duracion_bloque_min <> 0 THEN
    RAISE EXCEPTION 'La reservación debe iniciar al comienzo de un bloque de % minutos', a.duracion_bloque_min
      USING ERRCODE = 'UA422';
  END IF;
  SELECT c.zona_horaria INTO v_zona FROM cotos c WHERE c.id = a.coto_id;
  IF p_fecha + p_hora_inicio < (now() AT TIME ZONE v_zona) THEN
    RAISE EXCEPTION 'No se puede reservar en el pasado' USING ERRCODE = 'UA422';
  END IF;
  -- Sin visibilidad de la unidad, unidad_al_corriente no devuelve fila: decide la RLS del INSERT.
  IF a.requiere_al_corriente AND NOT coalesce((SELECT x.al_corriente FROM app.unidad_al_corriente(p_unidad) x), true) THEN
    RAISE EXCEPTION 'La unidad tiene adeudos vencidos; regulariza tu pago para reservar' USING ERRCODE = 'UA409';
  END IF;
  IF a.max_reservas_mes IS NOT NULL AND (
       SELECT count(*) FROM reservaciones r
        WHERE r.amenidad_id = p_amenidad AND r.unidad_id = p_unidad AND r.estado IN ('pendiente','confirmada')
          AND date_trunc('month', r.fecha) = date_trunc('month', p_fecha)) >= a.max_reservas_mes THEN
    RAISE EXCEPTION 'La unidad ya usó sus % reservaciones de este mes', a.max_reservas_mes USING ERRCODE = 'UA409';
  END IF;
  BEGIN
    INSERT INTO reservaciones (coto_id, amenidad_id, unidad_id, usuario_id, fecha, hora_inicio, hora_fin, estado, clave_idempotencia)
    VALUES (a.coto_id, p_amenidad, p_unidad, app.uid(), p_fecha, p_hora_inicio, v_fin, 'confirmada', p_clave)
    RETURNING id INTO v_id;
  EXCEPTION WHEN exclusion_violation THEN
    RAISE EXCEPTION 'Ese horario ya está apartado' USING ERRCODE = 'UA409';
  END;
  RETURN v_id;
END $$;

-- ─── 5.4 Marca blanca: el dominio propio solo cuenta verificado (lo escribe el worker) ───
ALTER TABLE organizaciones
  ADD COLUMN dominio_estado varchar(20),
  ADD COLUMN cf_hostname_id varchar(64),
  ADD COLUMN dominio_verificado_en timestamptz;
UPDATE organizaciones SET dominio_estado = 'pendiente' WHERE custom_domain IS NOT NULL;
ALTER TABLE organizaciones ADD CONSTRAINT organizaciones_dominio_ck CHECK (
      (custom_domain IS NULL AND dominio_estado IS NULL)
   OR (custom_domain IS NOT NULL AND dominio_estado IN ('pendiente', 'verificado', 'fallido')));

-- Cambiar el dominio reinicia su verificación: un owner no puede "heredar" un estado verificado.
-- ponytail: el hostname anterior queda registrado en Cloudflare; sin verificación ya no da marca ni CORS.
CREATE FUNCTION app.tg_dominio_pendiente() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.custom_domain IS DISTINCT FROM OLD.custom_domain THEN
    NEW.dominio_estado := CASE WHEN NEW.custom_domain IS NULL THEN NULL ELSE 'pendiente' END;
    NEW.cf_hostname_id := NULL;
    NEW.dominio_verificado_en := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dominio_pendiente BEFORE INSERT OR UPDATE OF custom_domain ON organizaciones
  FOR EACH ROW EXECUTE FUNCTION app.tg_dominio_pendiente();

CREATE OR REPLACE FUNCTION app.marca(p_dominio text DEFAULT NULL, p_slug text DEFAULT NULL)
RETURNS TABLE (org_id uuid, nombre text, logo_url text, color_primario text, color_secundario text, favicon_url text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT o.id, o.nombre::text, o.logo_url, o.color_primario::text, o.color_secundario::text, o.favicon_url
    FROM organizaciones o
   WHERE o.activo
     AND ((o.custom_domain = lower(p_dominio) AND o.dominio_estado = 'verificado') OR o.slug = lower(p_slug))
   ORDER BY (o.custom_domain = lower(p_dominio)) DESC NULLS LAST
   LIMIT 1
$$;

-- ─── 5.5 API de partners: cada llave tiene un usuario técnico org_admin (también pasa por RLS) ───
ALTER TABLE partner_api_keys
  ADD COLUMN usuario_id uuid REFERENCES usuarios(id),
  ADD COLUMN clave_idempotencia varchar(100),
  ADD CONSTRAINT partner_api_keys_ck CHECK (
        scopes <@ ARRAY['read', 'write']::text[] AND cardinality(scopes) >= 1
    -- La llave entra con aal2: solo desde IPs declaradas.
    AND cardinality(ip_whitelist) BETWEEN 1 AND 20
    AND key_prefix ~ '^ac_live_[0-9A-Za-z]{4}$');
CREATE INDEX partner_api_keys_usuario_idx ON partner_api_keys (usuario_id);
CREATE UNIQUE INDEX partner_api_keys_clave_idempotencia_key ON partner_api_keys (clave_idempotencia);

-- Devuelve (id, creada). Un reintento con la misma clave devuelve la llave existente sin volver a crearla.
CREATE FUNCTION app.crear_llave_partner(p_org uuid, p_nombre text, p_scopes text[], p_ips text[],
                                        p_hash text, p_prefijo text, p_clave text DEFAULT NULL)
RETURNS TABLE (id uuid, creada boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_usuario uuid := gen_random_uuid();
  v_id uuid;
BEGIN
  IF app.uid() IS NULL OR NOT (p_org = ANY (app.orgs_owner())) THEN
    RAISE EXCEPTION 'Solo el dueño de la organización crea llaves de partner' USING ERRCODE = 'UA403';
  END IF;
  IF p_clave IS NOT NULL THEN
    SELECT k.id INTO v_id FROM partner_api_keys k WHERE k.clave_idempotencia = p_clave AND k.org_id = p_org;
    IF FOUND THEN
      RETURN QUERY SELECT v_id, false;
      RETURN;
    END IF;
  END IF;
  -- auth_id aleatorio: ningún JWT resuelve a este usuario; solo la llave.
  INSERT INTO usuarios (id, auth_id, nombre, apellido_paterno, email, acepto_aviso_privacidad)
  VALUES (v_usuario, gen_random_uuid(), 'API', left(p_nombre, 100), 'partner-' || v_usuario || '@partners.invalid', true);
  INSERT INTO org_miembros (org_id, usuario_id, rol) VALUES (p_org, v_usuario, 'org_admin');
  INSERT INTO partner_api_keys (org_id, nombre, key_prefix, key_hash, scopes, ip_whitelist, usuario_id, clave_idempotencia)
  VALUES (p_org, p_nombre, p_prefijo, p_hash, p_scopes, p_ips, v_usuario, p_clave)
  RETURNING partner_api_keys.id INTO v_id;
  RETURN QUERY SELECT v_id, true;
END $$;

-- Revocar desactiva la llave y la membresía técnica (aunque alguien conserve el texto de la llave).
CREATE FUNCTION app.revocar_llave_partner(p_llave uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k partner_api_keys%ROWTYPE;
BEGIN
  SELECT * INTO k FROM partner_api_keys WHERE id = p_llave;
  IF NOT FOUND OR app.uid() IS NULL OR NOT (k.org_id = ANY (app.orgs_owner())) THEN
    RAISE EXCEPTION 'Llave no encontrada' USING ERRCODE = 'UA404';
  END IF;
  UPDATE partner_api_keys SET activo = false WHERE id = p_llave;
  UPDATE org_miembros SET activo = false WHERE org_id = k.org_id AND usuario_id = k.usuario_id;
END $$;

-- Resolución de la llave (sin JWT).
-- ponytail: no actualiza `ultimo_uso` (cada UPDATE dispararía la auditoría); el log de peticiones ya lo registra.
CREATE FUNCTION app.partner_por_llave(p_hash text)
RETURNS TABLE (llave_id uuid, usuario_id uuid, org_id uuid, scopes text[], ips text[], tier text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.id, k.usuario_id, k.org_id, k.scopes, k.ip_whitelist, o.tier_mayoreo::text
    FROM partner_api_keys k
    JOIN organizaciones o ON o.id = k.org_id AND o.activo
   WHERE k.key_hash = p_hash AND k.activo AND k.usuario_id IS NOT NULL
$$;

-- ─── Ejecución: lo de dispositivos/partners solo la API; lo de mantenimiento solo el worker ───
REVOKE EXECUTE ON FUNCTION
  app.mantener_particiones_acceso(),
  app.dispositivo_por_llave(text),
  app.registrar_eventos_dispositivo(uuid, jsonb),
  app.registrar_eventos_iot(text, jsonb),
  app.lista_blanca_iot(text),
  app.reservar_amenidad(uuid, uuid, date, time, integer, text),
  app.tg_dominio_pendiente(),
  app.crear_llave_partner(uuid, text, text[], text[], text, text, text),
  app.revocar_llave_partner(uuid),
  app.partner_por_llave(text)
FROM PUBLIC, app_service, app_worker;
GRANT EXECUTE ON FUNCTION
  app.dispositivo_por_llave(text),
  app.registrar_eventos_iot(text, jsonb),
  app.lista_blanca_iot(text),
  app.reservar_amenidad(uuid, uuid, date, time, integer, text),
  app.crear_llave_partner(uuid, text, text[], text[], text, text, text),
  app.revocar_llave_partner(uuid),
  app.partner_por_llave(text)
TO app_service;
GRANT EXECUTE ON FUNCTION
  app.mantener_particiones_acceso(),
  app.registrar_eventos_dispositivo(uuid, jsonb)
TO app_worker;
