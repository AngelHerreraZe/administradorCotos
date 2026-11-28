import crypto from 'node:crypto';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** SHA-256 hex: lo único que se guarda de una llave. */
export const hashLlave = (llave: string) => crypto.createHash('sha256').update(llave).digest('hex');

/**
 * `<prefijo><base62 de 32 bytes>`: se muestra una sola vez. `visible` (prefijo + 4) identifica la
 * llave en listados sin revelarla.
 */
export function generarLlave(prefijo: 'ac_dev_' | 'ac_live_'): { llave: string; hash: string; visible: string } {
  let n = BigInt(`0x${crypto.randomBytes(32).toString('hex')}`);
  let cuerpo = '';
  while (n > 0n) {
    cuerpo = BASE62[Number(n % 62n)] + cuerpo;
    n /= 62n;
  }
  cuerpo = cuerpo.padStart(43, '0');
  const llave = `${prefijo}${cuerpo}`;
  return { llave, hash: hashLlave(llave), visible: `${prefijo}${cuerpo.slice(0, 4)}` };
}
