import express from 'express';
import crypto from 'node:crypto';
import { BufferJSON, isJidGroup, jidNormalizedUser } from 'baileys';
import { AsyncLocalStorage } from 'node:async_hooks';
import { verificarTotp } from './totp.js';
import { conectarTodas, encerrarTodas, infoMensagem, instanciaDe, previa, principalConectada, removerInstancia } from './wa.js';
import * as contas from './contas.js';
import { lerInterativo, montarResposta, textoDaResposta, TIPOS_INTERATIVOS, TIPOS_RESPOSTA } from './interativo.js';

const { APP_USER, PORT = 3000 } = process.env;

// Cada requisição autenticada roda "dentro" da conta de quem chamou (AsyncLocalStorage).
// As funções abaixo sempre usam a conta da requisição atual, então um usuário nunca vê dados de outro.
const contaAtual = new AsyncLocalStorage();
const C = () => {
  const c = contaAtual.getStore();
  if (!c) throw new Error('requisição sem conta');
  return c;
};
const q = (sql, params) => C().q(sql, params);
const wa = new Proxy({}, { get: (_, k) => C().wa[k] });
const ativarCache = (...a) => C().ativarCache(...a);
const baixarMidia = (...a) => C().baixarMidia(...a);
const buscarNoCelular = (...a) => C().buscarNoCelular(...a);
const enviarConteudo = (...a) => C().enviarConteudo(...a);
const ficarOffline = (...a) => C().ficarOffline(...a);
const telefoneDe = (...a) => C().telefoneDe(...a);
process.on('unhandledRejection', (e) => console.error('erro não tratado:', e?.message || e));

// A biblioteca de criptografia do Baileys (libsignal) imprime sessões inteiras, com chaves
// privadas, via console.log/info. Isso não pode ir para os logs da hospedagem.
for (const metodo of ['log', 'info', 'warn']) {
  const original = console[metodo].bind(console);
  console[metodo] = (...args) => {
    const primeiro = typeof args[0] === 'string' ? args[0] : '';
    if (/^(Closing |Removing old closed session|Session already|Decrypted message with closed session|Opening session|Migrating session)/i.test(primeiro)) return;
    if (args.some((a) => a && typeof a === 'object' && ('_chains' in a || 'currentRatchet' in a || 'indexInfo' in a))) return;
    original(...args);
  };
}

// Se o banco falhar ao iniciar, tenta de novo até dar
async function iniciarContas(vez = 0) {
  try {
    await contas.prepararBanco();
    await contas.atualizarSchemas();
    conectarTodas();
  } catch (e) {
    const ms = Math.min(60_000, 2_000 * 2 ** vez);
    console.error(`falha ao iniciar (tento de novo em ${ms / 1000} s):`, e.message);
    setTimeout(iniciarContas, ms, Math.min(vez + 1, 5));
  }
}
iniciarContas();

// ---------- Contas, login e chave de API ----------
// Login por usuário e senha (cookie) ou pela chave de API de cada conta (header x-api-key).
// 2FA (TOTP_SECRET) vale só para a conta principal (APP_USER).
const TOTP_SECRET = process.env.TOTP_SECRET || '';
const SOMENTE_LEITURA = /^(1|true|sim|yes)$/i.test(process.env.READ_ONLY || '');
// Cadastro: aberto por padrão, até MAX_CONTAS contas (cada WhatsApp conectado usa memória do servidor).
// CADASTRO=fechado desliga; CODIGO_CONVITE=... exige esse código para se cadastrar.
const CADASTRO_ABERTO = !/^(fechado|nao|não|false|0)$/i.test(process.env.CADASTRO || '');
const MAX_CONTAS = Number(process.env.MAX_CONTAS) || 5;
const CODIGO_CONVITE = process.env.CODIGO_CONVITE || '';
const sessions = new Map(); // token do cookie -> id da conta
const safeEq = (a = '', b = '') => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const cookieToken = (req) => /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];

// Limite de tentativas: 5 erros por IP a cada 15 min; 30 erros no total trava o login por 15 min
const JANELA = 15 * 60_000;
// Cada tentativa é registrada antes de conferir a senha (senão várias ao mesmo tempo passam todas) e sai se der certo.
const falhas = new Map(); // ip -> [{ t }]
let falhasGlobais = [];
const ipDe = (req) => req.get('cf-connecting-ip') || req.ip;
function tentativas(ip) {
  const agora = Date.now();
  falhasGlobais = falhasGlobais.filter((x) => agora - x.t < JANELA);
  const lista = (falhas.get(ip) || []).filter((x) => agora - x.t < JANELA);
  falhas.set(ip, lista);
  if (falhasGlobais.length >= 30) return { bloqueado: true, ate: falhasGlobais[0].t + JANELA };
  if (lista.length >= 5) return { bloqueado: true, ate: lista[0].t + JANELA };
  return { bloqueado: false, restantes: 5 - lista.length };
}
// Cadastro: no máximo 3 contas novas por IP por hora
const cadastrosPorIp = new Map();

async function auth(req, res, next) {
  let u = null;
  const chave = req.get('x-api-key');
  if (chave) u = await contas.porChave(chave).catch(() => null);
  else if (sessions.has(cookieToken(req))) u = await contas.porId(sessions.get(cookieToken(req))).catch(() => null);
  if (!u?.schema) return res.status(401).json({ erro: 'não autenticado' });
  const conta = instanciaDe(u);
  req.conta = conta;
  contaAtual.run(conta, next);
}
function precisaConexao(req, res, next) {
  if (wa.state !== 'conectado') return res.status(503).json({ erro: 'WhatsApp não conectado', state: wa.state });
  next();
}

const app = express();
app.set('trust proxy', 1); // atrás do proxy HTTPS da Render
app.use(express.json());

app.get('/auth-info', async (req, res) => {
  const cheio = await contas.totalContas().then((n) => n >= MAX_CONTAS).catch(() => true);
  res.json({ doisFatores: !!TOTP_SECRET, cadastro: CADASTRO_ABERTO && !cheio, convite: !!CODIGO_CONVITE });
});
app.get('/healthz', (req, res) => res.json({ ok: true }));
// Separado do /healthz: sem WhatsApp o servidor continua saudável (é nele que se lê o QR).
// O despertador do GitHub consulta aqui e falha quando a conta principal cai. É público: só diz sim ou não.
app.get('/healthz/whatsapp', (req, res) => {
  const ok = principalConectada();
  res.status(ok ? 200 : 503).json({ ok });
});

function abrirSessao(res, req, id) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Strict; Path=/${req.secure ? '; Secure' : ''}`);
}

app.post('/login', async (req, res) => {
  const ip = ipDe(req);
  const t = tentativas(ip);
  if (t.bloqueado) {
    return res.status(429).json({ erro: `muitas tentativas erradas, tente de novo em ${Math.ceil((t.ate - Date.now()) / 60_000)} min` });
  }
  const { user, pass, codigo } = req.body || {};
  const esta = { t: Date.now() };
  falhas.get(ip).push(esta);
  falhasGlobais.push(esta);
  const u = await contas.porLogin(user).catch(() => null);
  const okSenha = !!u && await contas.conferirSenha(pass, u.senha_hash).catch(() => false);
  const principal = !!u && !!APP_USER && u.login === APP_USER.toLowerCase();
  const okTotp = !TOTP_SECRET || !principal || verificarTotp(TOTP_SECRET, codigo);
  if (okSenha && okTotp) {
    falhas.delete(ip);
    falhasGlobais = falhasGlobais.filter((x) => x !== esta);
    abrirSessao(res, req, u.id);
    return res.json({ ok: true });
  }
  console.warn(`login falhou (ip ${ip})`);
  const r = tentativas(ip);
  const qual = okSenha ? 'código 2FA inválido' : 'usuário ou senha inválidos';
  res.status(r.bloqueado ? 429 : 401).json({
    erro: r.bloqueado ? `${qual}; login bloqueado por 15 min` : `${qual} (${r.restantes} ${r.restantes === 1 ? 'tentativa restante' : 'tentativas restantes'})`,
  });
});

app.post('/cadastro', async (req, res) => {
  if (!CADASTRO_ABERTO) return res.status(403).json({ erro: 'cadastro fechado' });
  if (CODIGO_CONVITE && !safeEq(req.body.convite, CODIGO_CONVITE)) return res.status(403).json({ erro: 'código de convite inválido' });
  const ip = ipDe(req);
  const recentes = (cadastrosPorIp.get(ip) || []).filter((x) => Date.now() - x.t < 3_600_000);
  if (recentes.length >= 3) return res.status(429).json({ erro: 'muitos cadastros deste endereço; tente mais tarde' });
  // reserva a vez antes de criar; se não der certo, devolve
  const este = { t: Date.now() };
  cadastrosPorIp.set(ip, [...recentes, este]);
  try {
    const { usuario, chave } = await contas.criarConta(req.body.user, req.body.pass, MAX_CONTAS);
    console.log(`conta nova: ${usuario.login} (${usuario.schema})`);
    abrirSessao(res, req, usuario.id);
    res.json({ ok: true, login: usuario.login, chaveApi: chave });
  } catch (e) {
    cadastrosPorIp.set(ip, (cadastrosPorIp.get(ip) || []).filter((x) => x !== este));
    res.status(e.status || 500).json({ erro: e.message });
  }
});

app.post('/logout', (req, res) => {
  sessions.delete(cookieToken(req));
  res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/');
  res.json({ ok: true });
});

// Minha conta: ver login, gerar nova chave de API (a antiga para de funcionar), excluir a conta
app.get('/api/conta', auth, (req, res) => res.json({ login: req.conta.login }));
app.post('/api/conta/nova-chave', auth, async (req, res) => {
  res.json({ chaveApi: await contas.trocarChave(req.conta.id) });
});
app.post('/api/conta/excluir', auth, async (req, res) => {
  try {
    const u = await contas.porLogin(req.conta.login);
    if (!u || !(await contas.conferirSenha(req.body.pass, u.senha_hash))) return res.status(401).json({ erro: 'senha incorreta' });
    if (u.schema === 'zap') return res.status(400).json({ erro: 'a conta principal não pode ser excluída' });
    await removerInstancia(u.id);
    await contas.excluirConta(u);
    for (const [t, id] of sessions) if (id === u.id) sessions.delete(t);
    console.log(`conta excluída: ${u.login}`);
    res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/');
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ erro: e.message });
  }
});

app.get('/', (req, res) => res.sendFile('index.html', { root: import.meta.dirname }));

// ---------- API (usada pela página e pela outra IA) ----------
app.get('/api/status', auth, (req, res) => {
  req.conta.garantir(); // conta nova ou QR expirado: começa a conectar para gerar o QR
  res.json({ state: wa.state, qr: wa.qr, somenteLeitura: SOMENTE_LEITURA, login: req.conta.login, ...(wa.sincronizando && { sincronizando: true }), ...(wa.atrasado && { atrasado: true }) });
});

const pag = (req, padrao, max) => ({
  limit: Math.min(Math.max(Number(req.query.limit) || padrao, 1), max),
  offset: Math.max(Number(req.query.offset) || 0, 0),
});
const iso = (s) => (s ? new Date(Number(s) * 1000).toISOString() : null);
const tel = (d) => (d ? '+' + d : null);
const resposta = (itens, total, { limit, offset }) => {
  const temMais = offset + limit < total;
  return { itens, total, temMais, proximoOffset: temMais ? offset + limit : null };
};

// a mensagem completa (last_raw) é grande e só serve quando falta a prévia
const COLUNAS_CONVERSA = `jid, is_group, unread, last_ts, last_preview, last_type, last_from_me, phone, display_name, archived,
  case when last_preview is null then last_raw end as last_raw`;
// Linha do banco -> conversa da API. Completa o que faltar: telefone de @lid ainda sem mapeamento e prévia
async function conversaDaApi(c) {
  if (!c.is_group && !c.phone) c.phone = (await telefoneDe(c.jid).catch(() => null))?.slice(1) || null;
  if (c.last_preview == null && c.last_raw) {
    try {
      const m = JSON.parse(c.last_raw, BufferJSON.reviver);
      const info = infoMensagem(m);
      if (info) { c.last_preview = previa(info.tipo, info.texto); c.last_type = info.tipo; c.last_from_me = !!m.key?.fromMe; }
    } catch {}
  }
  return {
    id: c.jid,
    nome: c.display_name || tel(c.phone),
    telefone: c.is_group ? null : tel(c.phone),
    grupo: c.is_group,
    arquivada: c.archived,
    naoLidas: c.unread,
    ultimaMensagem: c.last_ts ? {
      data: iso(c.last_ts), deMim: c.last_from_me, tipo: c.last_type, previa: c.last_preview,
    } : null,
  };
}

// Conversas, da mais recente para a mais antiga. ?q= filtra por nome ou número.
// ?arquivadas=nao|sim|todas  sem isso: a lista vem sem as arquivadas (como no WhatsApp) e a busca procura em todas
// `cursor`: ponto de partida para /api/novidades (lido antes da consulta, para não perder nada no meio)
app.get('/api/chats', auth, async (req, res) => {
  const p = pag(req, 10, 50);
  const texto = (req.query.q || '').trim();
  const dig = texto.replace(/\D/g, '');
  const cursor = req.conta.cursor(), atualizado = wa.emDia;
  const pedido = String(req.query.arquivadas || (texto ? 'todas' : 'nao'));
  if (!['nao', 'sim', 'todas'].includes(pedido)) return res.status(400).json({ erro: 'arquivadas: use nao, sim ou todas' });
  const quais = pedido === 'todas' ? [true, false] : [pedido === 'sim'];
  // sem busca: escolhe a página pelo índice e só resolve nome e telefone dessas conversas
  const [r, t] = texto
    ? [await q(
      `select ${COLUNAS_CONVERSA}, count(*) over() as total from zap.chat_view
       where (display_name ilike '%' || $1 || '%' or ($2 <> '' and phone like '%' || $2 || '%')) and archived = any($5)
       order by last_ts desc nulls last limit $3 offset $4`, [texto, dig, p.limit, p.offset, quais])]
    : await Promise.all([
      q(`select ${COLUNAS_CONVERSA} from zap.chat_view
         where jid = any(array(select c.jid from zap.chats c where c.archived = any($3) order by c.last_ts desc nulls last limit $1 offset $2))
         order by last_ts desc nulls last`, [p.limit, p.offset, quais]),
      q('select count(*) filter (where archived = any($1)) as total, count(*) filter (where archived)::int as arquivadas from zap.chats', [quais]),
    ]);
  const total = Number((t || r).rows[0]?.total || 0);
  res.json({ ...resposta(await Promise.all(r.rows.map(conversaDaApi)), total, p), ...(t && { arquivadas: t.rows[0].arquivadas }), atualizado, cursor });
});

// Só o que mudou desde `desde` (cursor de /api/chats ou da chamada anterior). Nada mudou = não toca no banco.
// ?espera=25 segura a resposta até algo mudar (ou até 25 s): fica quase em tempo real com o mínimo de chamadas.
const MAX_NOVIDADES = 50;
app.get('/api/novidades', auth, async (req, res) => {
  const { conta } = req;
  const desde = String(req.query.desde || '');
  const espera = Math.min(Math.max(Number(req.query.espera) || 0, 0), 25);
  if (desde && espera) await conta.esperarNovidade(desde, espera * 1000, res);
  if (res.destroyed) return; // o cliente desistiu
  const base = { atualizado: wa.emDia, ...(wa.sincronizando && { sincronizando: true }), cursor: conta.cursor() };
  if (!desde) return res.json({ mudou: false, ...base });
  const lista = conta.novidadesDesde(desde);
  if (!lista || lista.length > MAX_NOVIDADES) return res.json({ mudou: true, recarregar: true, ...base });
  if (!lista.length) return res.json({ mudou: false, ...base });
  const tipos = new Map(lista.map((x) => [x.jid, x.tipos]));
  const r = await q(`select ${COLUNAS_CONVERSA} from zap.chat_view where jid = any($1) order by last_ts desc nulls last`, [[...tipos.keys()]]);
  const conversas = await Promise.all(r.rows.map(async (c) => ({ ...await conversaDaApi(c), mudancas: tipos.get(c.jid) })));
  res.json({ mudou: conversas.length > 0, ...base, ...(conversas.length && { conversas }) });
});

// Contatos (pessoas com telefone), quem conversou por último primeiro
app.get('/api/contacts', auth, async (req, res) => {
  const p = pag(req, 10, 50);
  const texto = (req.query.q || '').trim();
  const dig = texto.replace(/\D/g, '');
  const r = await q(
    `with p as (
       select coalesce(case when c.jid like '%@s.whatsapp.net' then c.jid end, c.pn, lm.pn) as pn_jid, c.name, c.notify, c.verified_name
       from zap.contacts c left join zap.lid_map lm on lm.lid = c.jid
     ), g as (
       select pn_jid, max(name) as name, max(notify) as notify, max(verified_name) as vname
       from p where pn_jid is not null group by pn_jid
     ), ult as (
       select coalesce(case when ch.jid like '%@s.whatsapp.net' then ch.jid end, l2.pn) as pn_jid, max(ch.last_ts) as ts
       from zap.chats ch left join zap.lid_map l2 on l2.lid = ch.jid where not ch.is_group group by 1
     )
     select g.pn_jid, coalesce(g.name, g.notify, g.vname) as nome, split_part(g.pn_jid, '@', 1) as phone,
            g.name is not null as salvo, ult.ts, count(*) over() as total
     from g left join ult on ult.pn_jid = g.pn_jid
     where ($1 = '' or coalesce(g.name, g.notify, g.vname) ilike '%' || $1 || '%' or ($2 <> '' and g.pn_jid like '%' || $2 || '%'))
     order by ult.ts desc nulls last, nome nulls last limit $3 offset $4`,
    [texto, dig, p.limit, p.offset]);
  const total = Number(r.rows[0]?.total || 0);
  res.json(resposta(r.rows.map((c) => ({
    id: c.pn_jid, nome: c.nome || tel(c.phone), telefone: tel(c.phone), salvo: c.salvo, ultimaConversa: iso(c.ts),
  })), total, p));
});

// A mesma pessoa pode ter a conversa salva pelo telefone e/ou pelo LID
async function jidsDaConversa(jid) {
  if (isJidGroup(jid)) return [jid];
  const r = await q('select lid, pn from zap.lid_map where lid = $1 or pn = $1', [jid]);
  return [...new Set([jid, ...r.rows.flatMap((x) => [x.lid, x.pn])])];
}

const ROTULO = {
  chat: 'texto', image: 'imagem', video: 'vídeo', audio: 'áudio', ptt: 'áudio de voz', document: 'documento',
  sticker: 'figurinha', location: 'localização', vcard: 'contato', multi_vcard: 'contatos', poll_creation: 'enquete',
  revoked: 'mensagem apagada', gp2: 'aviso do grupo', call_log: 'chamada', event: 'evento',
  interativo: 'menu interativo', resposta: 'resposta a menu', produto: 'produto', convite: 'convite de grupo',
};
const COM_MIDIA = new Set(['image', 'video', 'audio', 'ptt', 'document', 'sticker']);

const tipoDe = (t) => (TIPOS_INTERATIVOS.has(t) ? 'interativo' : TIPOS_RESPOSTA.has(t) ? 'resposta'
  : t === 'productMessage' ? 'produto' : t === 'groupInviteMessage' ? 'convite' : t);

// Menus: botões, listas e formulários (e as respostas a eles)
async function detalhesInterativo(item, raw) {
  const m = JSON.parse(raw, BufferJSON.reviver);
  if (item.tipo === 'resposta') { item.texto = textoDaResposta(m.message) || item.texto; return; }
  const info = lerInterativo(m.message);
  if (!info) return;
  item.interativo = info;
  item.texto = '';
  // formulário: campos que já foram enviados antes para o mesmo formulário (a empresa define os campos)
  const forms = [...info.opcoes, ...(info.cartoes || []).flatMap((c) => c.opcoes)].filter((o) => o.tipo === 'formulario');
  for (const f of forms) {
    f.camposConhecidos = [];
    if (!f.flowId) continue;
    const r = await q(
      `select raw from zap.messages where type in ('interactiveResponseMessage', 'resposta')
       and raw like '%' || $1 || '%' order by ts desc limit 1`, [f.flowId]);
    if (!r.rows[0]) continue;
    const resp = JSON.parse(r.rows[0].raw, BufferJSON.reviver);
    const p = JSON.parse(resp.message?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson || '{}');
    f.camposConhecidos = Object.keys(p).filter((k) => !['flow_token', 'wa_flow_response_params'].includes(k));
  }
}

function detalhes(item, raw) {
  const m = JSON.parse(raw, BufferJSON.reviver);
  const msg = m.message || {};
  const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message || msg.viewOnceMessageV2?.message || msg.documentWithCaptionMessage?.message || msg;
  const c = Object.values(inner).find((v) => v && typeof v === 'object') || {};
  item.encaminhada = !!c.contextInfo?.isForwarded;
  if (c.contextInfo?.quotedMessage) item.respondendo = true;
  if (COM_MIDIA.has(item.tipo)) {
    item.midia = {
      disponivel: !!(c.directPath || c.url),
      url: `/api/media?chat=${encodeURIComponent(item.chat)}&id=${encodeURIComponent(item.id)}`,
      mimetype: c.mimetype || null,
      nomeArquivo: c.fileName || null,
      duracaoSeg: c.seconds || undefined,
    };
  }
  if (item.tipo === 'location') {
    item.localizacao = { lat: c.degreesLatitude, lng: c.degreesLongitude, nome: c.name || c.address || null };
  }
  if (item.tipo === 'vcard' || item.tipo === 'multi_vcard') {
    const cards = item.tipo === 'vcard' ? [c] : c.contacts || [];
    item.contatos = cards.map((x) => ({
      nome: x.displayName || /FN:(.*)/.exec(x.vcard || '')?.[1]?.trim() || null,
      telefones: [...(x.vcard || '').matchAll(/TEL[^:]*:(.*)/g)].map((t) => t[1].trim()),
    }));
  }
  if (item.tipo === 'poll_creation') item.enquete = { pergunta: c.name, opcoes: (c.options || []).map((o) => o.optionName) };
}

const CONSULTA_MENSAGENS = `select m.chat_jid, m.id, m.from_me, m.sender_jid, m.push_name, m.ts, m.type, m.body, m.raw,
            coalesce(ct.name, ct.notify, ct.verified_name) as nome_contato,
            coalesce(case when m.sender_jid like '%@s.whatsapp.net' then m.sender_jid end, lm.pn) as sender_pn
     from zap.messages m
     left join zap.lid_map lm on lm.lid = m.sender_jid
     left join lateral (
       select c.name, c.notify, c.verified_name from zap.contacts c
       where c.jid = m.sender_jid or c.jid = lm.pn or c.lid = m.sender_jid
       order by (c.name is not null) desc limit 1
     ) ct on true
     where m.chat_jid = any($1)`;
// Linha do banco -> mensagem da API
async function mensagemDaApi(m) {
  const item = {
    id: m.id,
    chat: m.chat_jid,
    deMim: m.from_me,
    autor: m.from_me
      ? { nome: 'Eu', telefone: null }
      : { id: m.sender_jid, nome: m.nome_contato || m.push_name || null, telefone: m.sender_pn ? tel(m.sender_pn.split('@')[0]) : await telefoneDe(m.sender_jid) },
    tipo: tipoDe(m.type),
    tipoRotulo: ROTULO[tipoDe(m.type)] || m.type,
    suportado: tipoDe(m.type) in ROTULO,
    texto: m.body || '',
    data: iso(m.ts),
    encaminhada: false,
  };
  if (m.type !== 'chat' || m.raw.includes('isForwarded') || m.raw.includes('quotedMessage')) {
    try { detalhes(item, m.raw); } catch {}
  }
  if (item.tipo === 'interativo' || item.tipo === 'resposta') {
    try { await detalhesInterativo(item, m.raw); } catch (e) { console.error('menu ilegível:', e.message); }
  }
  return item;
}

// Mensagens de uma conversa, das mais novas para as mais antigas:
// ?id=<id da conversa>&limit=20&offset=0  (offset=20 traz as 20 anteriores)
// ?id=...&depois=<id da última mensagem que você tem>  só as mais novas que ela
app.get('/api/messages', auth, async (req, res) => {
  const p = pag(req, 20, 100);
  if (!req.query.id) return res.status(400).json({ erro: 'informe ?id= da conversa' });
  const jid = jidNormalizedUser(req.query.id);
  const jids = await jidsDaConversa(jid);
  if (req.query.depois) {
    await ativarCache(jids);
    // O horário do WhatsApp só tem segundos: inclui as do mesmo segundo (podem repetir; ignore pelo id).
    // Página de pelo menos 20 para essas repetições não travarem o avanço.
    const limite = Math.max(p.limit, 20);
    const r = await q(`with ref as (select max(ts) as ts from zap.messages where chat_jid = any($1) and id = $2)
      ${CONSULTA_MENSAGENS} and m.id <> $2 and m.ts >= (select ts from ref) order by m.ts, m.id limit $3`, [jids, req.query.depois, limite + 1]);
    const atualizado = wa.emDia;
    if (!r.rows.length) {
      const existe = await q('select 1 from zap.messages where chat_jid = any($1) and id = $2 limit 1', [jids, req.query.depois]);
      if (!existe.rows.length) return res.status(404).json({ erro: 'mensagem de "depois" não encontrada nesta conversa: leia sem "depois"' });
    }
    return res.json({ itens: await Promise.all(r.rows.slice(0, limite).map(mensagemDaApi)), temMais: r.rows.length > limite, atualizado });
  }
  const conversas = await q('select jid from zap.chats where jid = any($1) order by last_ts desc nulls last', [jids]);
  if (!conversas.rows.length) return res.status(404).json({ erro: 'conversa não encontrada: ' + req.query.id });
  // abriu a conversa: a partir de agora as mensagens dela ficam guardadas (cache)
  await ativarCache(conversas.rows.map((x) => x.jid));

  const consultar = () => q(`${CONSULTA_MENSAGENS} order by m.ts desc limit $2 offset $3`, [jids, p.limit + 1, p.offset]);
  let r = await consultar();
  // `atualizado`: conectado ao WhatsApp e sem fila atrasada, então as mensagens novas chegam em tempo real e as recentes estão em dia.
  // `historico`: só sobre mensagens MAIS ANTIGAS que as que estão salvas:
  //   'parcial'        há mais no banco (use proximoOffset)
  //   'completo'       o celular confirmou que não há mais antigas (início da conversa)
  //   'nao_confirmado' não deu para perguntar ao celular agora; pedir de novo com proximoOffset tenta outra vez
  const atualizado = wa.emDia;
  let historico = 'parcial', aviso = null, temMais = r.rows.length > p.limit;
  if (!temMais) {
    const chave = conversas.rows.map((x) => x.jid).sort().join('|');
    // Pedir histórico ao celular faz ele mostrar "sincronizando". Só pergunta quando alguém pede
    // explicitamente uma página mais antiga (offset > 0); a primeira página usa só o que está salvo.
    const st = p.offset > 0 ? await historicoDoCelular(chave, jids)
      : (await inicioJaConfirmado(chave)) ? 'completo' : 'nao_perguntado';
    if (st === 'nao_perguntado') {
      historico = 'nao_confirmado';
      temMais = r.rows.length > 0;
    } else if (st === 'recebido') {
      const antes = r.rows.length;
      r = await consultar();
      // chegaram mais antigas: pode haver ainda mais (a próxima página pergunta de novo)
      if (r.rows.length > antes) { historico = 'parcial'; temMais = true; }
      else { historico = 'completo'; confirmarInicio(chave); }
    } else if (st === 'completo' || st === 'sem_ancora') {
      historico = 'completo';
    } else if (st === 'pulado') {
      // já perguntou há pouco (a esta ou a outra conversa); não incomoda o celular de novo agora
      historico = 'nao_confirmado';
      temMais = true;
      aviso = 'Mensagens mais antigas: o celular foi consultado há pouco. Tente de novo em alguns minutos.';
    } else if (st === 'desconectado') {
      historico = 'nao_confirmado';
      aviso = 'WhatsApp desconectado agora: mostrando só o que já estava salvo (mensagens recentes podem estar faltando)';
    } else {
      // sem_resposta, erro ou tentativa recente que falhou (pulado_falhou)
      historico = 'nao_confirmado';
      temMais = true;
      aviso = (atualizado ? 'As mensagens recentes estão atualizadas, mas o' : 'O') + ' celular não respondeu ao pedido de mensagens mais antigas. '
        + 'Para tentar de novo, peça a próxima página (proximoOffset).';
    }
  }
  const linhas = r.rows.slice(0, p.limit).reverse(); // ordem cronológica

  const itens = await Promise.all(linhas.map(mensagemDaApi));
  res.json({
    itens,
    temMais,
    proximoOffset: temMais ? p.offset + linhas.length : null,
    atualizado,
    historico,
    ...(aviso && { aviso }),
  });
});

// Busca de mensagens antigas no celular. Cada pedido faz o celular mostrar "sincronizando", então:
// - início já confirmado (guardado no banco): nunca pergunta de novo
// - no máximo 1 pedido a cada 20 s no total, e 1 por conversa a cada 2 min
const inicioConfirmado = new Set(); // "schema:chave"
const ultimaBusca = new Map(); // "schema:chave" -> momento do último pedido
const ultimoPedido = new Map(); // schema -> momento do último pedido (de qualquer conversa)
const INTERVALO_CONVERSA = 2 * 60_000, INTERVALO_GLOBAL = 20_000;
async function inicioJaConfirmado(chave) {
  if (inicioConfirmado.has(C().schema + ':' + chave)) return true;
  const r = await q('select 1 from zap.auth where id = $1', ['inicio:' + chave]).catch(() => ({ rows: [] }));
  if (r.rows.length) inicioConfirmado.add(C().schema + ':' + chave);
  return r.rows.length > 0;
}
function confirmarInicio(chave) {
  inicioConfirmado.add(C().schema + ':' + chave);
  q('insert into zap.auth (id, value) values ($1, $2) on conflict (id) do nothing', ['inicio:' + chave, '1']).catch(() => {});
}
async function historicoDoCelular(chave, jids) {
  if (await inicioJaConfirmado(chave)) return 'completo';
  const agora = Date.now();
  const k = C().schema + ':' + chave;
  if (agora - (ultimaBusca.get(k) || 0) < INTERVALO_CONVERSA || agora - (ultimoPedido.get(C().schema) || 0) < INTERVALO_GLOBAL) return 'pulado';
  ultimaBusca.set(k, agora);
  ultimoPedido.set(C().schema, agora);
  return buscarNoCelular(jids).catch(() => 'erro');
}

// Só estes abrem no navegador. O resto (HTML, SVG, PDF...) veio de outra pessoa e poderia rodar código dentro do painel: vira download
const MIDIA_SEGURA = /^(image\/(jpeg|png|webp|gif)|(audio|video)\/[\w.+-]+)(;\s*codecs=[\w.," +-]+)?$/i;
// Baixa a mídia de uma mensagem (imagem, áudio, vídeo, documento, figurinha)
app.get('/api/media', auth, precisaConexao, async (req, res) => {
  const r = await q('select raw from zap.messages where chat_jid = $1 and id = $2', [req.query.chat, req.query.id]);
  if (!r.rows[0]) return res.status(404).json({ erro: 'mensagem não encontrada' });
  try {
    const { buffer, mimetype, filename } = await baixarMidia(r.rows[0].raw);
    const segura = MIDIA_SEGURA.test(mimetype);
    res.setHeader('Content-Type', segura ? mimetype : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Content-Disposition', (segura ? 'inline' : 'attachment') + (filename ? "; filename*=UTF-8''" + encodeURIComponent(filename) : ''));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buffer);
  } catch (e) {
    res.status(410).json({ erro: 'mídia indisponível (expirou no WhatsApp ou não está mais no celular): ' + e.message });
  }
});

// Resolve um destinatário (para confirmar antes de enviar): ?id=...  ou  ?numero=5511...
async function resolverDestino({ id, numero }) {
  if (!id && numero) {
    const dig = String(numero).replace(/\D/g, '');
    if (dig.length < 8) throw Object.assign(new Error('número inválido'), { status: 400 });
    const [r] = await wa.sock.onWhatsApp(dig); // resolve o 9º dígito etc.
    if (!r?.exists) throw Object.assign(new Error('número não tem WhatsApp'), { status: 404 });
    id = r.jid;
  }
  if (!id) throw Object.assign(new Error('informe id ou numero'), { status: 400 });
  id = jidNormalizedUser(id);
  const jids = await jidsDaConversa(id);
  const r = await q(
    `select display_name from zap.chat_view where jid = any($1) and display_name is not null
     union all
     select coalesce(c.name, c.notify, c.verified_name) from zap.contacts c
     where (c.jid = any($1) or c.pn = any($1)) and coalesce(c.name, c.notify, c.verified_name) is not null
     limit 1`, [jids]);
  return { id, nome: r.rows[0]?.display_name || null, telefone: isJidGroup(id) ? null : await telefoneDe(id), grupo: !!isJidGroup(id) };
}
app.get('/api/recipient', auth, precisaConexao, async (req, res) => {
  try {
    res.json(await resolverDestino(req.query));
  } catch (e) {
    res.status(e.status || 400).json({ erro: e.message });
  }
});

// ---------- Dados do contato (ou grupo): foto, nomes, número, recado, perfil comercial, produtos ----------
// Nada disso é guardado no banco: é consultado no WhatsApp na hora.
const comLimite = (p, ms = 8000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('sem resposta do WhatsApp')), ms))]);
const motivo = (e) => {
  const c = e?.output?.statusCode || e?.data;
  if (c === 401 || c === 403) return 'privado (as configurações de privacidade do contato não permitem ver)';
  if (c === 404 || /item-not-found/.test(e?.message || '')) return 'não tem';
  return e?.message || 'erro';
};
const isoSeg = (s) => (s ? new Date(Number(s) * 1000).toISOString() : null);
const DIAS = { sun: 'dom', mon: 'seg', tue: 'ter', wed: 'qua', thu: 'qui', fri: 'sex', sat: 'sáb' };
const hhmm = (v) => { const min = Number(v); return v == null || v === "" || !Number.isFinite(min) ? null : `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, "0")}`; };

async function produtosDe(jid, limite, cursor) {
  const r = await comLimite(wa.sock.getCatalog({ jid, limit: limite, cursor }), 6000);
  return {
    itens: (r.products || []).filter((p) => !p.isHidden).map((p) => ({
      id: p.id,
      nome: p.name || null,
      descricao: p.description || null,
      // o WhatsApp guarda o preço multiplicado por 1000
      preco: Number.isFinite(p.price) ? p.price / 1000 : null,
      moeda: p.currency || null,
      link: p.url || null,
      codigo: p.retailerId || null,
      imagem: p.imageUrls?.original || p.imageUrls?.requested || null,
    })),
    proximoCursor: r.nextPageCursor || null,
  };
}

app.get('/api/contact', auth, precisaConexao, async (req, res) => {
  let base;
  try { base = await resolverDestino(req.query); } catch (e) { return res.status(e.status || 400).json({ erro: e.message }); }
  const { id } = base;
  const jids = await jidsDaConversa(id);
  const avisos = {};
  const tentar = async (campo, fn) => { try { return await comLimite(fn()); } catch (e) { avisos[campo] = motivo(e); return null; } };

  const out = { id, grupo: base.grupo, nome: base.nome, telefone: base.telefone };

  const [foto, conversa] = await Promise.all([
    tentar('foto', () => wa.sock.profilePictureUrl(id, 'image')),
    q(`select jid, last_ts, unread from zap.chat_view where jid = any($1) order by last_ts desc nulls last limit 1`, [jids]).then((r) => r.rows[0]),
  ]);
  // link direto do WhatsApp (expira depois de um tempo; peça de novo se der 403)
  out.foto = foto || null;
  out.conversa = conversa ? { id: conversa.jid, ultimaMensagem: iso(conversa.last_ts), naoLidas: conversa.unread || 0 } : null;

  if (base.grupo) {
    const g = await tentar('grupo', () => wa.sock.groupMetadata(id));
    if (g) {
      const parts = await Promise.all((g.participants || []).map(async (p) => {
        const pjid = p.phoneNumber || p.id;
        return { id: p.id, telefone: await telefoneDe(pjid).catch(() => null), admin: p.admin || null };
      }));
      out.grupoInfo = {
        nome: g.subject || null,
        descricao: g.desc || null,
        criadoEm: isoSeg(g.creation),
        criador: g.owner || null,
        totalParticipantes: g.size || parts.length,
        soAdminsMandam: !!g.announce,
        soAdminsEditam: !!g.restrict,
        participantes: parts,
      };
      out.nome = out.nome || g.subject || null;
    }
    return res.json({ ...out, ...(Object.keys(avisos).length && { avisos }) });
  }

  // Pessoa ou empresa
  const c = await q(
    `select name, notify, verified_name, lid, pn from zap.contacts
     where jid = any($1) or pn = any($1) or lid = any($1) order by (name is not null) desc limit 1`, [jids]);
  const ct = c.rows[0] || {};
  const lid = jids.find((j) => j.endsWith('@lid')) || ct.lid || null;
  out.lid = lid;
  out.nomes = {
    salvoNaAgenda: ct.name || null, // como está salvo no seu celular
    perfil: ct.notify || null, // o nome que a pessoa colocou no WhatsApp
    empresaVerificada: ct.verified_name || null,
  };

  // o catálogo só responde pelo número (@s.whatsapp.net), não pelo LID; pede junto para não somar esperas
  const pnJid = ct.pn || jids.find((j) => j.endsWith('@s.whatsapp.net'))
    || (base.telefone ? base.telefone.replace(/\D/g, '') + '@s.whatsapp.net' : null);
  // catálogo é opcional (?produtos=N): nos testes o WhatsApp não respondeu a esse pedido, e esperar atrasa tudo
  const lim = Math.min(50, Math.max(0, Number(req.query.produtos ?? 0) || 0));
  const catalogo = lim > 0 && pnJid
    ? produtosDe(pnJid, lim, req.query.cursor).then((v) => ({ v }), (e) => ({ e }))
    : Promise.resolve(null);
  const [recado, empresa] = await Promise.all([
    tentar('recado', () => wa.sock.fetchStatus(id)),
    tentar('empresa', () => wa.sock.getBusinessProfile(id)),
  ]);
  const st = recado?.[0]?.status;
  out.recado = st && (st.status || st.setAt) ? { texto: st.status || null, desde: st.setAt ? new Date(st.setAt).toISOString() : null } : null;
  if (!out.recado && !avisos.recado) avisos.recado = 'não tem ou é privado';

  out.empresa = null;
  if (empresa && (empresa.description || empresa.category || empresa.email || empresa.website?.length || empresa.address)) {
    const h = empresa.business_hours;
    out.empresa = {
      descricao: empresa.description || null,
      categoria: empresa.category || null,
      email: empresa.email || null,
      sites: empresa.website || [],
      endereco: empresa.address || null,
      horario: h?.timezone || h?.business_config?.length ? {
        fusoHorario: h.timezone || null,
        dias: (h.business_config || []).map((d) => ({
          dia: DIAS[d.day_of_week] || d.day_of_week,
          modo: d.mode === 'open_24h' ? 'aberto 24h' : d.mode === 'appointment_only' ? 'só com agendamento' : d.mode === 'specific_hours' ? 'horário' : d.mode,
          abre: d.mode === 'specific_hours' ? hhmm(d.open_time) : null,
          fecha: d.mode === 'specific_hours' ? hhmm(d.close_time) : null,
        })),
      } : null,
    };
  }

  // Produtos (catálogo), só para empresas: ?produtos=N (até 50), ?cursor= para a próxima página
  out.produtos = null;
  const cat = await catalogo;
  if (out.empresa && cat) {
    if (cat.v) out.produtos = cat.v;
    else avisos.produtos = cat.e?.message === 'sem resposta do WhatsApp'
      ? 'o WhatsApp não respondeu ao pedido de catálogo (a empresa pode não ter catálogo, ou a consulta não funciona nesta versão)'
      : motivo(cat.e);
  }

  res.json({ ...out, ...(Object.keys(avisos).length && { avisos }) });
});

// Envia mensagem: { "id": "..." } ou { "numero": "5511999999999" }, mais { "texto": "..." }
// Responde a um menu: { chat, id (da mensagem), escolha: { tipo: 'resposta'|'lista', id } | { tipo: 'formulario', campos } }
app.post('/api/interact', auth, precisaConexao, async (req, res) => {
  if (SOMENTE_LEITURA) return res.status(403).json({ erro: 'modo só leitura: envio desativado (READ_ONLY)' });
  try {
    const { chat, id, escolha } = req.body;
    if (!chat || !id || !escolha?.tipo) return res.status(400).json({ erro: 'informe chat, id e escolha' });
    const r = await q('select raw from zap.messages where chat_jid = $1 and id = $2', [chat, id]);
    if (!r.rows[0]) return res.status(404).json({ erro: 'mensagem não encontrada (abra a conversa antes)' });
    const original = JSON.parse(r.rows[0].raw, BufferJSON.reviver);
    const conteudo = montarResposta(original.message, escolha);
    const msg = await enviarConteudo(chat, conteudo, original);
    const texto = textoDaResposta(conteudo) || JSON.stringify(escolha);
    const destino = await resolverDestino({ id: chat });
    const via = req.get('x-api-key') ? 'api' : 'web';
    await q('insert into zap.send_log (via, chat_jid, phone, text, message_id) values ($1, $2, $3, $4, $5)',
      [via, chat, destino.telefone, '[resposta a menu] ' + texto, msg.key.id]);
    res.json({ ok: true, id: msg.key.id, resposta: texto, destino });
  } catch (e) {
    res.status(e.status || 400).json({ erro: e.message });
  }
});

app.post('/api/send', auth, precisaConexao, async (req, res) => {
  if (SOMENTE_LEITURA) return res.status(403).json({ erro: 'modo só leitura: envio desativado (READ_ONLY)' });
  try {
    const { texto } = req.body;
    if (!texto?.trim()) return res.status(400).json({ erro: 'texto vazio' });
    const destino = await resolverDestino(req.body);
    const msg = await wa.sock.sendMessage(destino.id, { text: texto });
    ficarOffline();
    const via = req.get('x-api-key') ? 'api' : 'web';
    await q('insert into zap.send_log (via, chat_jid, phone, text, message_id) values ($1, $2, $3, $4, $5)',
      [via, destino.id, destino.telefone, texto, msg?.key?.id || null]);
    res.json({ ok: true, id: msg?.key?.id, destino });
  } catch (e) {
    res.status(e.status || 400).json({ erro: e.message });
  }
});

// Qualquer erro não tratado vira JSON (a página mostra a mensagem)
app.use((err, req, res, next) => {
  console.error(req.method, req.path, err);
  res.status(500).json({ erro: err?.message || 'erro interno' });
});

app.listen(PORT, () => console.log(`Abra http://localhost:${PORT}` + (SOMENTE_LEITURA ? ' (modo só leitura)' : '') + (TOTP_SECRET ? ' (2FA na conta principal)' : '') + (CADASTRO_ABERTO ? ` (cadastro aberto, até ${MAX_CONTAS} contas)` : '')));

// Plano grátis da Render: o serviço dorme após 15 min sem visitas, e dormindo o WhatsApp desconecta.
// O servidor se visita pelo endereço público a cada 10 min (a Render conta isso como visita).
// Reserva: .github/workflows/despertador.yml acorda o site se ele chegar a dormir.
const URL_PUBLICA = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
if (URL_PUBLICA) {
  setInterval(() => {
    fetch(URL_PUBLICA + '/healthz', { signal: AbortSignal.timeout(15_000) })
      .catch((e) => console.warn('auto-visita falhou:', e.message));
  }, 10 * 60_000).unref();
}

// Deploy no Render: a instância antiga recebe SIGTERM. Fecha o WhatsApp sem reconectar,
// senão ela e a nova ficam tomando a sessão uma da outra.
for (const sinal of ['SIGTERM', 'SIGINT']) {
  process.on(sinal, async () => {
    console.log(`${sinal} recebido: encerrando as conexões do WhatsApp`);
    await encerrarTodas();
    setTimeout(() => process.exit(0), 1500); // dá tempo de terminar gravações pendentes
  });
}
