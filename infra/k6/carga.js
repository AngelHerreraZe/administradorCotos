// k6 (plan §9 5.7): residentes (estado de cuenta, pases), caseta (validar) y administración (resumen).
// docker run --rm -v <dir-de-datos>:/datos -v <repo>/infra/k6:/scripts grafana/k6 run /scripts/carga.js
import { check, sleep } from 'k6';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

const D = JSON.parse(open('/datos/admcotos-k6.json'));
const BASE = __ENV.BASE_URL || 'http://host.docker.internal:4100/api/v1';
const VUS = Number(__ENV.VUS || 1000);
const DURACION = __ENV.DURACION || '60s';
const errores5xx = new Counter('errores_5xx');

export const options = {
  scenarios: {
    residentes: { executor: 'constant-vus', vus: Math.round(VUS * 0.7), duration: DURACION, exec: 'residente' },
    caseta: { executor: 'constant-vus', vus: Math.round(VUS * 0.2), duration: DURACION, exec: 'caseta' },
    administracion: {
      executor: 'constant-vus',
      vus: Math.round(VUS * 0.1),
      duration: DURACION,
      exec: 'administracion',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<200'],
    'http_req_duration{scenario:residentes}': ['p(95)<200'],
    'http_req_duration{scenario:caseta}': ['p(95)<200'],
    'http_req_duration{scenario:administracion}': ['p(95)<200'],
    errores_5xx: ['count==0'],
    checks: ['rate>0.99'],
  },
};

const json = (token) => ({ headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
const contar = (r) => {
  if (r.status >= 500) errores5xx.add(1);
  return r;
};

export function residente() {
  const r = D.residentes[(__VU * 7919 + __ITER) % D.residentes.length];
  const edo = contar(http.get(`${BASE}/unidades/${r.unidadId}/estado-cuenta`, json(r.token)));
  check(edo, { 'estado de cuenta 200': (x) => x.status === 200 });
  if (__ITER % 5 === 0) {
    const pase = contar(
      http.post(`${BASE}/unidades/${r.unidadId}/pases`, JSON.stringify({ nombreInvitado: 'Visita k6' }), json(r.token)),
    );
    check(pase, { 'pase 201': (x) => x.status === 201 });
  } else {
    const lista = contar(http.get(`${BASE}/unidades/${r.unidadId}/pases?limite=10`, json(r.token)));
    check(lista, { 'pases 200': (x) => x.status === 200 });
  }
  sleep(1);
}

export function caseta() {
  // Un pase "frecuente" sembrado por unidad: QR válido (hash de 'k6-<unidad>' calculado en la siembra).
  const r = D.residentes[(__VU * 31 + __ITER) % D.residentes.length];
  const hash = r.hash;
  const v = contar(
    http.post(`${BASE}/cotos/${D.cotoId}/caseta/validar`, JSON.stringify({ tokenHash: hash }), json(D.guardia)),
  );
  check(v, { 'validar 200': (x) => x.status === 200 });
  sleep(1);
}

export function administracion() {
  const res = contar(http.get(`${BASE}/cotos/${D.cotoId}/resumen`, json(D.admin)));
  check(res, { 'resumen 200': (x) => x.status === 200 });
  sleep(1);
}
