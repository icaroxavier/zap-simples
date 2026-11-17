import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import pkg from 'whatsapp-web.js';
const { Client, NoAuth } = pkg;

const { APP_USER, APP_PASS, API_KEY, PORT = 3000 } = process.env;
if (!APP_USER || !APP_PASS || !API_KEY) {
  console.error('Defina APP_USER, APP_PASS e API_KEY no arquivo .env');
  process.exit(1);
}

// erros soltos do Puppeteer não devem derrubar o servidor inteiro
process.on('unhandledRejection', (e) => console.error('erro não tratado:', e?.message || e));

// ---------- WhatsApp ----------
// Caminho curto de propósito: no Windows, caminhos > 260 caracteres quebram o banco do WhatsApp Web
const LOG_FILE = process.env.LOG_FILE || 'envios.log';
const SESSION_DIR = process.env.SESSION_DIR || path.join(os.homedir(), '.zap-simples', 'session');
let state = 'iniciando';
let qrDataUrl = null;

// Usa o Chrome/Edge já instalado (ou CHROME_PATH no .env); se nada for achado, usa o Chromium do Puppeteer
const browserPath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find((p) => p && fs.existsSync(p));

let wa;
function criarCliente() {
  const c = new Client({
    // A sessão fica num perfil do Chrome (não precisa ler o QR de novo a cada vez).
    // Obs.: LocalAuth da lib quebra no Windows (tenta apagar a pasta com o Chrome aberto -> EBUSY)
    authStrategy: new NoAuth(),
    puppeteer: { headless: true, executablePath: browserPath, userDataDir: SESSION_DIR, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] },
    // o padrão da lib é um Chrome 101 antigo, que o WhatsApp Web atual não aceita direito
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
    authTimeoutMs: 90000,
  });
  c.on('qr', async (qr) => { state = 'aguardando_qr'; qrDataUrl = await QRCode.toDataURL(qr); });
  c.on('authenticated', () => { state = 'autenticado'; qrDataUrl = null; });
  c.on('ready', () => { state = 'conectado'; qrDataUrl = null; console.log('WhatsApp conectado'); });
  c.on('auth_failure', (m) => { state = 'falha_auth: ' + m; });
  c.on('disconnected', (r) => { state = 'desconectado: ' + r; });
  return c;
}

async function iniciarWhatsApp() {
  wa = criarCliente();
  state = 'iniciando';
  try {
    await wa.initialize();
  } catch (e) {
    // O WhatsApp Web recarrega a página no início; a própria lib refaz a injeção sozinha.
    if (String(e?.message).includes('Execution context was destroyed')) return;
    state = 'erro ao iniciar, tentando de novo em 10s: ' + (e?.message || e);
    console.error(state);
    try { await wa.destroy(); } catch {}
    setTimeout(iniciarWhatsApp, 10000);
  }
}
iniciarWhatsApp();

// O WhatsApp Web às vezes manda um perfil deslogado para a nova página /login/, que a lib
// ainda não reconhece (fica esperando para sempre). Nessa página não há sessão a perder,
// então limpamos os dados do site e voltamos para a página principal, onde o QR funciona.
setInterval(async () => {
  const page = wa?.pupPage;
  if (!page || state === 'conectado' || !page.url().includes('web.whatsapp.com/login')) return;
  try {
    console.log('Página /login/ detectada: limpando dados do WhatsApp Web e recarregando');
    const cdp = await page.createCDPSession();
    for (const origin of ['https://web.whatsapp.com', 'https://www.whatsapp.com', 'https://whatsapp.com']) {
      await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    }
    await cdp.send('Network.clearBrowserCookies'); // este Chrome é só do app, não afeta o seu navegador
    await cdp.detach();
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'load' });
  } catch (e) {
    console.error('falha ao sair de /login/:', e.message);
  }
}, 5000);

// ---------- Auth (login único + chave de API) ----------
const sessions = new Set();
const safeEq = (a = '', b = '') => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const cookieToken = (req) => /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];

function auth(req, res, next) {
  if (safeEq(req.get('x-api-key'), API_KEY)) return next();
  if (sessions.has(cookieToken(req))) return next();
  res.status(401).json({ erro: 'não autenticado' });
}
function needReady(req, res, next) {
  if (state !== 'conectado') return res.status(503).json({ erro: 'WhatsApp não conectado', state });
  next();
}

const app = express();
app.set('trust proxy', 1); // atrás do proxy HTTPS da Render
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.post('/login', (req, res) => {
  if (safeEq(req.body.user, APP_USER) && safeEq(req.body.pass, APP_PASS)) {
    const t = crypto.randomBytes(24).toString('hex');
    sessions.add(t);
    res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/${req.secure ? '; Secure' : ''}`);
    return res.json({ ok: true });
  }
  res.status(401).json({ erro: 'usuário ou senha inválidos' });
});
app.post('/logout', (req, res) => {
  sessions.delete(cookieToken(req));
  res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/');
  res.json({ ok: true });
});

app.get('/', (req, res) => res.sendFile('index.html', { root: import.meta.dirname }));

// ---------- API (usada pela página e pela outra IA) ----------
app.get('/api/status', auth, (req, res) => res.json({ state, qr: qrDataUrl }));

// Paginação: ?limit= (padrão 10, máx 50) e ?offset= (padrão 0).
// Resposta: { itens, total, temMais, proximoOffset }
function paginar(lista, req) {
  const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const itens = lista.slice(offset, offset + limit);
  const temMais = offset + limit < lista.length;
  return { itens, total: lista.length, temMais, proximoOffset: temMais ? offset + limit : null };
}

// Conversas recentes (inclui grupos). ?q= filtra por nome
app.get('/api/chats', auth, needReady, async (req, res) => {
  const q = (req.query.q || '').toLowerCase();
  const chats = (await wa.getChats())
    .filter((c) => !q || (c.name || '').toLowerCase().includes(q))
    .map((c) => ({ id: c.id._serialized, nome: c.name, grupo: c.isGroup, naoLidas: c.unreadCount }));
  res.json(paginar(chats, req));
});

// Busca contatos por nome ou número
app.get('/api/contacts', auth, needReady, async (req, res) => {
  const q = (req.query.q || '').toLowerCase();
  const contacts = (await wa.getContacts())
    .filter((c) => c.isUser && c.id.server === 'c.us')
    .filter((c) => !q || [c.name, c.pushname, c.number].some((v) => (v || '').toLowerCase().includes(q)))
    .map((c) => ({ id: c.id._serialized, nome: c.name || c.pushname || c.number, numero: c.number, salvo: c.isMyContact }));
  res.json(paginar(contacts, req));
});

// Lê mensagens de uma conversa, das mais novas para as mais antigas:
// ?id=5511999999999@c.us&limit=20&offset=0  (offset=20 traz as 20 anteriores, etc.)
const MAX_MSGS = 500;
app.get('/api/messages', auth, needReady, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  if (offset + limit > MAX_MSGS) return res.status(400).json({ erro: `limite de ${MAX_MSGS} mensagens por conversa` });
  if (!req.query.id) return res.status(400).json({ erro: 'informe ?id= da conversa' });
  const chat = await wa.getChatById(req.query.id).catch(() => null);
  if (!chat) return res.status(404).json({ erro: 'conversa não encontrada: ' + req.query.id });
  // fetchMessages só traz "as últimas N", então pedimos offset+limit (+1 para saber se tem mais)
  const msgs = await chat.fetchMessages({ limit: offset + limit + 1 });
  const fim = msgs.length - offset;
  const pagina = msgs.slice(Math.max(fim - limit, 0), Math.max(fim, 0));
  const temMais = msgs.length > offset + limit && offset + limit < MAX_MSGS;
  res.json({
    itens: pagina.map((m) => ({
      deMim: m.fromMe,
      autor: m.author || m.from,
      texto: m.body || (m.hasMedia ? `[${m.type}]` : ''),
      data: new Date(m.timestamp * 1000).toISOString(),
    })), // ordem cronológica (mais antiga primeiro)
    temMais,
    proximoOffset: temMais ? offset + limit : null,
  });
});

// Envia mensagem: { "id": "...@c.us" } ou { "numero": "5511999999999" }, mais { "texto": "..." }
app.post('/api/send', auth, needReady, async (req, res) => {
  try {
    let { id, numero, texto } = req.body;
    if (!texto) return res.status(400).json({ erro: 'texto vazio' });
    if (!id && numero) {
      const found = await wa.getNumberId(String(numero).replace(/\D/g, '')); // resolve o 9º dígito etc.
      if (!found) return res.status(404).json({ erro: 'número não tem WhatsApp' });
      id = found._serialized;
    }
    const msg = await wa.sendMessage(id, texto);
    const via = req.get('x-api-key') ? 'api' : 'web';
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()}\t${via}\t${id}\t${JSON.stringify(texto)}\n`);
    res.json({ ok: true, id: msg.id._serialized });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

// Qualquer erro não tratado vira JSON (a página mostra a mensagem)
app.use((err, req, res, next) => {
  console.error(req.method, req.path, err);
  res.status(500).json({ erro: err?.message || 'erro interno' });
});

app.listen(PORT, () => console.log(`Abra http://localhost:${PORT}`));
