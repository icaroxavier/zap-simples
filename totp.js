// TOTP (RFC 6238) sem dependências: o mesmo código de 6 dígitos do Google Authenticator, Authy etc.
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function gerarSegredo(bytes = 20) {
  const buf = crypto.randomBytes(bytes);
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

function base32ParaBuffer(s) {
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase().replace(/\s/g, '')) {
    const v = B32.indexOf(c);
    if (v < 0) throw new Error('segredo TOTP inválido');
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function codigo(segredo, passo) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(passo));
  const h = crypto.createHmac('sha1', base32ParaBuffer(segredo)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// Aceita o código atual e o de 30s antes/depois (relógio do celular levemente fora)
export function verificarTotp(segredo, entrada) {
  const s = String(entrada || '').replace(/\D/g, '');
  if (s.length !== 6) return false;
  const passo = Math.floor(Date.now() / 30000);
  return [-1, 0, 1].some((d) => crypto.timingSafeEqual(Buffer.from(codigo(segredo, passo + d)), Buffer.from(s)));
}

export const otpauthUrl = (segredo, conta = 'admin') =>
  `otpauth://totp/Zap%20Simples:${encodeURIComponent(conta)}?secret=${segredo}&issuer=Zap%20Simples`;
