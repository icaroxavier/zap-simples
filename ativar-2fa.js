// Ativa o segundo fator (2FA): gera um segredo, mostra o QR para o app autenticador
// e grava TOTP_SECRET no .env. Rode: node ativar-2fa.js   (depois reinicie o servidor)
import fs from 'node:fs';
import QRCode from 'qrcode';
import { gerarSegredo, otpauthUrl } from './totp.js';

const env = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';
if (/^TOTP_SECRET=/m.test(env)) {
  console.log('O 2FA já está ativo (TOTP_SECRET no .env). Para refazer, apague essa linha e rode de novo.');
  process.exit(0);
}
const segredo = gerarSegredo();
const user = /^APP_USER=(.*)$/m.exec(env)?.[1] || 'admin';
console.log('\nEscaneie com Google Authenticator, Authy, Microsoft Authenticator etc.:\n');
console.log(await QRCode.toString(otpauthUrl(segredo, user), { type: 'terminal', small: true }));
console.log('Ou digite este código no app: ' + segredo + '\n');
fs.appendFileSync('.env', (env.endsWith('\n') || !env ? '' : '\n') + `TOTP_SECRET=${segredo}\n`);
console.log('TOTP_SECRET gravado no .env. Reinicie o servidor para valer.');
console.log('Obs.: a chave de API (x-api-key) continua funcionando sem 2FA.\n');
