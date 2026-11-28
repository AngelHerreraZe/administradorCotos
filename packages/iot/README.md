# @admcotos/iot — Fase 5

Contratos y piezas compartidas de los dispositivos de caseta (plan §9 5.2):

- `EventoIot` / `LoteEventos`: eventos validados con Zod; `eventosParaSql` los entrega a `app.registrar_eventos_*` (idempotentes por `eventoId`).
- `firmarListaBlanca` / `verificarListaBlanca`: lista blanca offline firmada con Ed25519 y vigencia de 24 h. La API firma con `IOT_LISTA_PRIVATE_KEY`; el hub verifica los bytes exactos de `datos` con la llave pública.
- `iniciarPuenteMqtt`: puente MQTT 5 que **solo** conecta por `mqtts://` con certificado de cliente y verificación del broker (`rejectUnauthorized`). Se suscribe a `coto/<cotoId>/<tipo>` con payload `{ dispositivoId, eventos }`.

Requisitos del broker (infraestructura): CA propia, un certificado por dispositivo, ACL que ate cada certificado a su tópico `coto/<cotoId>/<tipo>`, y nunca expuesto a Internet sin mTLS.
