// Conexão com o WhatsApp via Baileys (sem navegador) e gravação de tudo no Postgres
import makeWASocket, {
  Browsers, BufferJSON, generateWAMessageFromContent, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion,
  getContentType, isJidBroadcast, isJidGroup, isJidNewsletter, isJidStatusBroadcast, isLidUser,
  jidNormalizedUser, makeCacheableSignalKeyStore, normalizeMessageContent, toNumber,
} from 'baileys';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import pino from 'pino';
import QRCode from 'qrcode';
import { consultaDaConta, dedupe, pool, q as qGlobal, upsertMany as upsertManyBase } from './db.js';
import { todas } from './contas.js';
import { limparSessao, temSessao, usePgAuthState } from './pg-auth-state.js';
import { lerInterativo, textoDaResposta, TIPOS_INTERATIVOS, TIPOS_RESPOSTA } from './interativo.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'fatal' });


// ---------- Normalização de mensagens ----------
const TIPO_POR_CONTEUDO = {
  conversation: 'chat',
  extendedTextMessage: 'chat',
  imageMessage: 'image',
  videoMessage: 'video',
  ptvMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  documentWithCaptionMessage: 'document',
  stickerMessage: 'sticker',
  locationMessage: 'location',
  liveLocationMessage: 'location',
  contactMessage: 'vcard',
  contactsArrayMessage: 'multi_vcard',
  pollCreationMessage: 'poll_creation',
  pollCreationMessageV2: 'poll_creation',
  pollCreationMessageV3: 'poll_creation',
  eventMessage: 'event',
  callLogMesssage: 'call_log',
};
// Conteúdos que não viram "mensagem" na conversa
const IGNORAR = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage', 'keepInChatMessage', 'encReactionMessage']);

export function infoMensagem(m) {
  const content = normalizeMessageContent(m.message);
  const ct = content ? getContentType(content) : null;
  if (!ct) {
    if (m.messageStubType) return { tipo: 'gp2', texto: '' }; // aviso de sistema (entrou no grupo, mudou nome etc.)
    return null;
  }
  if (IGNORAR.has(ct)) return null;
  if (TIPOS_INTERATIVOS.has(ct)) {
    const info = lerInterativo(m.message);
    return { tipo: 'interativo', texto: [info?.cabecalho, info?.texto].filter(Boolean).join(' · ') };
  }
  if (TIPOS_RESPOSTA.has(ct)) return { tipo: 'resposta', texto: textoDaResposta(m.message) || '' };
  if (ct === 'productMessage') return { tipo: 'produto', texto: content[ct]?.product?.title || '' };
  if (ct === 'groupInviteMessage') return { tipo: 'convite', texto: content[ct]?.groupName || '' };
  const c = content[ct] || {};
  let tipo = TIPO_POR_CONTEUDO[ct] || ct; // tipo desconhecido fica com o nome cru (a página avisa)
  if (ct === 'audioMessage' && c.ptt) tipo = 'ptt';
  const doc = ct === 'documentWithCaptionMessage' ? c.message?.documentMessage || {} : c;
  const texto =
    content.conversation || c.text || c.caption || doc.caption ||
    (tipo === 'poll_creation' ? c.name : '') || (tipo === 'event' ? c.name : '') || '';
  return { tipo, texto };
}

const ts = (m) => toNumber(m.messageTimestamp || 0);
export const previa = (tipo, texto) => {
  const ROT = { chat: '', image: 'imagem', video: 'vídeo', audio: 'áudio', ptt: 'áudio de voz', document: 'documento', sticker: 'figurinha', location: 'localização', vcard: 'contato', multi_vcard: 'contatos', poll_creation: 'enquete', gp2: 'aviso do grupo', call_log: 'chamada', event: 'evento', interativo: 'menu', produto: 'produto', convite: 'convite de grupo' };
  if (tipo === 'resposta') return '↩ ' + (texto || '').slice(0, 78);
  if (tipo === 'chat') return (texto || '').slice(0, 80);
  return `[${ROT[tipo] ?? tipo}]` + (texto ? ' ' + texto.slice(0, 60) : '');
};

// Remove miniaturas em base64 antes de salvar (ocupam espaço e não são necessárias para baixar a mídia)
const semMiniatura = (k, v) => (k === 'jpegThumbnail' || k === 'thumbnailDirectPath' ? undefined : BufferJSON.replacer(k, v));

function ignorarChat(jid) {
  return !jid || isJidStatusBroadcast(jid) || isJidBroadcast(jid) || isJidNewsletter(jid);
}

// Teste local (MODO_TESTE=1): não conecta a conta principal (schema zap) nem disputa a sessão com a produção.
const MODO_TESTE = /^(1|true|sim)$/i.test(process.env.MODO_TESTE || '');

// ---------- Dona da sessão: só uma instância conecta por vez ----------
// No deploy, a versão nova sobe antes da antiga desligar. As duas usando a mesma sessão se derrubam
// ("connectionReplaced"). Regra: quem subiu por último é a dona (registrada no banco, com batida a cada 20 s).
// Quem perde a sessão e não é a dona fica em espera, e só assume se a dona parar de bater.
const EU = `${process.env.RENDER_INSTANCE_ID || hostname()}-${process.pid}-${Date.now()}`;
const DONA = 'instancia-ativa';
const BATIDA_MS = 20_000, VENCE_MS = 75_000;
let souDona = false;
let emEspera = false;

async function lerDona() {
  const r = await qGlobal('select value from contas.controle where id = $1', [DONA]);
  try { return r.rows[0] ? JSON.parse(r.rows[0].value) : null; } catch { return null; }
}
async function marcarDona() {
  if (MODO_TESTE) { souDona = true; return; } // teste local: não disputa a sessão com a produção
  await qGlobal('insert into contas.controle (id, value) values ($1, $2) on conflict (id) do update set value = excluded.value',
    [DONA, JSON.stringify({ eu: EU, batida: Date.now() })]);
  souDona = true;
}
if (!MODO_TESTE) setInterval(async () => {
  if (encerrando) return;
  try {
    const d = await lerDona();
    if (souDona) {
      if (d && d.eu !== EU) { souDona = false; return; } // outra instância assumiu; o close cuida do resto
      await marcarDona();
    } else if (emEspera && (!d || Date.now() - d.batida > VENCE_MS)) {
      console.log('a outra instância parou de responder; assumindo a sessão');
      emEspera = false;
      await marcarDona();
      conectarTodas();
    }
  } catch (e) { console.error('batida da sessão falhou:', e.message); }
}, BATIDA_MS).unref();

// ---------- Contas: uma conexão de WhatsApp por conta ----------
let encerrando = false;
const instancias = new Map(); // id da conta -> instância

export function instanciaDe(u) {
  let c = instancias.get(u.id);
  if (!c) { c = criarInstancia(u); instancias.set(u.id, c); }
  return c;
}
// Conecta todas as contas que já leram o QR alguma vez (as outras conectam quando a pessoa abre o painel)
// Se o banco falhar no meio, repete até dar: conectar de novo quem já está conectado não faz nada.
export async function conectarTodas(vez = 0) {
  if (encerrando) return;
  try {
    for (const u of await todas()) {
      const c = instanciaDe(u);
      if (await temSessao(c.q)) c.conectar().catch(() => {}); // se falhar, a própria conta agenda outra tentativa
    }
  } catch (e) {
    const ms = Math.min(60_000, 2_000 * 2 ** vez);
    console.error(`falha ao conectar as contas (tento de novo em ${ms / 1000} s):`, e.message);
    setTimeout(conectarTodas, ms, Math.min(vez + 1, 5));
  }
}
// O WhatsApp da conta principal (schema zap) está conectado agora? (usado pelo /healthz/whatsapp)
// Conectada, mas sem conseguir ficar em dia por mais de 10 min, também conta como problema
export const principalConectada = () => [...instancias.values()].some((c) => c.schema === 'zap' && c.wa.state === 'conectado' && c.wa.atrasadaHa < 10 * 60_000);
// Servidor desligando (deploy): fecha tudo sem reconectar
export async function encerrarTodas() {
  encerrando = true;
  for (const c of instancias.values()) await c.encerrar();
}
// Conta excluída: desvincula o aparelho no celular e esquece a instância
export async function removerInstancia(id) {
  const c = instancias.get(id);
  if (!c) return;
  if (c.wa.sock && c.wa.state === 'conectado') await Promise.race([c.wa.sock.logout().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
  await c.encerrar();
  instancias.delete(id);
}

function criarInstancia({ id, login, schema }) {
const q = consultaDaConta(schema);
const upsertMany = (tabela, cols, rows, conflito, atualizar) => upsertManyBase(tabela, cols, rows, conflito, atualizar, q);
// ---------- Novidades: o que mudou desde a última consulta (como o WhatsApp Web, que só recebe diferenças) ----------
// Fica só na memória: responder "nada mudou" não toca no banco. Cada mudança ganha um número (versao);
// o cursor é "<época>.<versao>". A época muda quando o servidor reinicia, e aí quem consulta recarrega a lista.
const EPOCA = randomBytes(4).toString('hex');
let versao = 0;
const mudancas = new Map(); // chat_jid -> { v, mensagem?, edicao?, arquivo? } (versão da última mudança de cada tipo)
const ouvintes = new Set(); // consultas em espera (long polling)
let timerAviso = null;
function acordar() {
  if (timerAviso || !ouvintes.size) return;
  // junta mudanças que chegam em rajada numa resposta só
  timerAviso = setTimeout(() => { timerAviso = null; for (const fn of [...ouvintes]) fn(); }, 100);
}
// Chamar só depois de gravar no banco. Sem tipos = mudou só algum dado (nome, não lidas).
function marcar(jid, ...tipos) {
  const m = mudancas.get(jid) || {};
  m.v = ++versao;
  for (const t of tipos) m[t] = versao;
  mudancas.set(jid, m);
  acordar();
}
const cursor = () => `${EPOCA}.${versao}`;
const lerCursor = (c) => {
  const [epoca, n] = String(c).split('.');
  return epoca === EPOCA && /^\d+$/.test(n || '') && Number(n) <= versao ? Number(n) : null;
};
// null = cursor desconhecido (servidor reiniciou): recarregar tudo
function novidadesDesde(c) {
  const n = lerCursor(c);
  if (n == null) return null;
  return [...mudancas].filter(([, m]) => m.v > n)
    .map(([jid, m]) => ({ jid, tipos: ['mensagem', 'edicao', 'arquivo'].filter((t) => m[t] > n) }));
}
// Espera até `ms` por qualquer mudança (inclusive conectar/desconectar). `res`: desiste se o cliente for embora.
function esperarNovidade(c, ms, res) {
  if (lerCursor(c) !== versao || ouvintes.size >= 20) return Promise.resolve();
  return new Promise((resolve) => {
    const fim = () => { clearTimeout(timer); ouvintes.delete(fim); res.off('close', fim); resolve(); };
    const timer = setTimeout(fim, ms);
    ouvintes.add(fim);
    res.on('close', fim);
  });
}

// Estado e QR também contam como novidade: quem está esperando fica sabendo na hora
let estado = 'parado', qrAtual = null, sincronizando = false, atrasado = false;
let atrasadoDesde = 0; // 0 = em dia. Atravessa as reconexões: só zera quando a fila termina
const wa = {
  sock: null, me: null,
  get state() { return estado; },
  set state(s) { if (s !== estado) { estado = s; versao++; acordar(); } },
  get qr() { return qrAtual; },
  set qr(q) { if (q !== qrAtual) { qrAtual = q; versao++; acordar(); } },
  // acabou de ler o QR e o celular ainda está mandando as conversas
  get sincronizando() { return sincronizando; },
  set sincronizando(s) { if (s !== sincronizando) { sincronizando = s; versao++; acordar(); } },
  // conectado, mas o WhatsApp ainda não entregou tudo o que chegou enquanto estava fora
  get atrasado() { return atrasado; },
  set atrasado(s) { if (s !== atrasado) { atrasado = s; versao++; acordar(); } },
  get atrasadaHa() { return atrasadoDesde ? Date.now() - atrasadoDesde : 0; },
  get emDia() { return estado === 'conectado' && !atrasado; },
};
let desligada = false;

// ---------- Gravação no banco ----------
async function salvarLidMaps(pares) {
  const rows = pares.filter((p) => p?.lid && p?.pn).map((p) => ({ lid: jidNormalizedUser(p.lid), pn: jidNormalizedUser(p.pn) }));
  await upsertMany('lid_map', ['lid', 'pn'], rows, 'lid', ['pn']);
}

async function salvarContatos(contatos) {
  const rows = contatos.filter((c) => c?.id && !isJidGroup(c.id)).map((c) => ({
    jid: jidNormalizedUser(c.id),
    lid: c.lid ? jidNormalizedUser(c.lid) : (isLidUser(c.id) ? jidNormalizedUser(c.id) : null),
    pn: c.phoneNumber ? jidNormalizedUser(c.phoneNumber) : null,
    name: c.name || null,
    notify: c.notify || null,
    verified_name: c.verifiedName || null,
  }));
  await upsertMany('contacts', ['jid', 'lid', 'pn', 'name', 'notify', 'verified_name'], rows, 'jid', [
    'lid = coalesce(excluded.lid, contacts.lid)', 'pn = coalesce(excluded.pn, contacts.pn)',
    'name = coalesce(excluded.name, contacts.name)', 'notify = coalesce(excluded.notify, contacts.notify)',
    'verified_name = coalesce(excluded.verified_name, contacts.verified_name)', 'updated_at = now()',
  ]);
  await salvarLidMaps(contatos.map((c) => ({ lid: c.lid || (isLidUser(c.id) ? c.id : null), pn: c.phoneNumber })));
}

// syncType: de qual histórico veio (0 = inicial, 6 = mensagens antigas pedidas ao celular; sem ele = conversa nova)
async function salvarChats(chats, { syncType } = {}) {
  // hasOwn: o protobuf devolve um padrão (0) quando o WhatsApp não mandou a contagem, e isso não pode zerar a nossa.
  // Só no histórico inicial, que é o retrato completo, faltar quer dizer zero. O pedido de antigas nunca mexe.
  const naoLidas = (c) => (syncType === 6 ? null
    : Object.hasOwn(c, 'unreadCount') && typeof c.unreadCount === 'number' ? Math.max(c.unreadCount, 0)
    : syncType === 0 ? 0 : null);
  const rows = chats.filter((c) => c?.id && !ignorarChat(c.id)).map((c) => ({
    jid: jidNormalizedUser(c.id),
    name: c.name || c.subject || null,
    is_group: isJidGroup(c.id),
    unread: naoLidas(c),
    last_ts: c.conversationTimestamp ? toNumber(c.conversationTimestamp) : null,
  }));
  for (const comContagem of [true, false]) {
    const parte = rows.filter((r) => (r.unread != null) === comContagem).map((r) => ({ ...r, unread: r.unread ?? 0 }));
    await upsertMany('chats', ['jid', 'name', 'is_group', 'unread', 'last_ts'], parte, 'jid', [
      'name = coalesce(excluded.name, chats.name)', 'is_group = excluded.is_group',
      // o histórico chega aos poucos, por minutos: se já entrou mensagem mais nova aqui, a contagem dele está velha
      ...(comContagem ? ['unread = case when coalesce(chats.last_ts, 0) <= coalesce(excluded.last_ts, 0) then excluded.unread else chats.unread end'] : []),
      'last_ts = greatest(chats.last_ts, excluded.last_ts)', 'updated_at = now()',
    ]);
  }
  for (const r of rows) marcar(r.jid);
  // hasOwn: o protobuf devolve um padrão quando o WhatsApp não mandou o campo
  for (const c of chats) if (c?.id && Object.hasOwn(c, 'archived') && typeof c.archived === 'boolean') await salvarArquivada(c.id, c.archived);
}

// Arquivou ou desarquivou. Vale para os dois ids da pessoa (telefone e LID)
async function salvarArquivada(id, arquivada) {
  const jid = jidNormalizedUser(id);
  const r = await q(`update zap.chats set archived = $2 where archived <> $2 and (jid = $1
    or jid in (select lid from zap.lid_map where pn = $1) or jid in (select pn from zap.lid_map where lid = $1)) returning jid`, [jid, arquivada]);
  for (const x of r.rows) marcar(x.jid, 'arquivo');
}
// O WhatsApp só manda o que mudou desde a última vez. Quem já estava conectado antes de guardarmos as arquivadas
// precisa reler o registro do começo ('regular_low', onde elas ficam). Uma vez por vínculo.
const LIDAS = 'arquivadas-lidas', LEITURA = '2'; // aumente LEITURA para todas as contas relerem
let timerArquivadas, relendo = false;
function lerArquivadasEm(ms) {
  clearTimeout(timerArquivadas);
  timerArquivadas = setTimeout(async () => {
    const sock = wa.sock;
    if (!sock || wa.state !== 'conectado') return;
    try {
      if ((await q('select 1 from zap.auth where id = $1 and value = $2', [LIDAS, LEITURA])).rows.length) return;
      await sock.authState.keys.set({ 'app-state-sync-version': { regular_low: null } });
      // false = não é a sincronização inicial: nela o Baileys segura cada marcação até a conversa vir no histórico,
      // que já passou, e ela nunca chegaria aqui.
      // O registro também traz "lida" de meses atrás: `relendo` ignora isso, para não zerar as não lidas de hoje.
      relendo = true;
      try {
        await sock.resyncAppState(['regular_low'], false);
        sock.ev.flush(); // entrega os eventos agora, ainda com `relendo` ligado
      } finally { relendo = false; }
      await q('insert into zap.auth (id, value) values ($1, $2) on conflict (id) do update set value = excluded.value', [LIDAS, LEITURA]);
      await enfileirar('arquivadas', async () => {
        const n = await q('select count(*)::int as n from zap.chats where archived');
        console.log(`[${login}]`, `arquivadas lidas do WhatsApp: ${n.rows[0].n}`);
      });
    } catch (e) { console.error(`[${login}]`, 'não deu para ler as arquivadas:', e.message); }
  }, ms);
  timerArquivadas.unref();
}

// ---------- Mensagens: cache sob demanda ----------
// Só guardamos no banco as mensagens de conversas que alguém abriu (chats.cached = true).
// As demais ficam só na memória (somem num reinício) e a conversa guarda apenas a última mensagem (prévia).
const memoria = new Map(); // chat_jid -> Map(id -> row)
const MAX_POR_CHAT = 200;
const MAX_TOTAL = 5000;
let totalMemoria = 0;
function guardarNaMemoria(r) {
  let m = memoria.get(r.chat_jid);
  if (!m) memoria.set(r.chat_jid, (m = new Map()));
  if (m.get(r.id)?.corrigida) return; // entregue de novo: vale a versão apagada ou editada
  if (!m.has(r.id)) totalMemoria++;
  m.set(r.id, r);
  if (m.size > MAX_POR_CHAT) { m.delete(m.keys().next().value); totalMemoria--; } // descarta a mais antiga que entrou
  // passou do limite geral: descarta as conversas mais antigas da memória
  for (const [jid, msgs] of memoria) {
    if (totalMemoria <= MAX_TOTAL) break;
    if (jid === r.chat_jid) continue;
    totalMemoria -= msgs.size;
    memoria.delete(jid);
  }
}

// Quem está esperando o celular mandar o histórico de uma conversa (busca sob demanda)
const esperandoHistorico = new Map(); // chat_jid -> [resolve]
function avisarHistorico(chats) {
  for (const c of chats) {
    const lista = esperandoHistorico.get(c);
    if (!lista) continue;
    esperandoHistorico.delete(c);
    lista.forEach((fn) => fn(true));
  }
}

// Mensagem apagada ou editada: o original salvo (raw) ganha uma marca, para nunca voltar à tela.
// raw é um objeto JSON em texto: a marca entra antes da última chave.
const MARCADA = `like '%"_corrigida":%'`;
const marcaDaCorrecao = (c) => `,"_corrigida":${JSON.stringify(c)}}`;
const comMarca = (raw, marca) => raw.slice(0, -1) + marca;

const linhaDe = (m, info, chat) => ({
  chat_jid: chat, id: m.key.id, from_me: !!m.key.fromMe,
  sender_jid: m.key.fromMe ? wa.me : jidNormalizedUser(m.key.participant || m.key.remoteJid),
  push_name: m.pushName || null, ts: ts(m),
  type: m._corrigida?.apagada ? 'revoked' : info.tipo, body: m._corrigida ? m._corrigida.texto ?? '' : info.texto,
  raw: JSON.stringify(m, semMiniatura),
});

// novas: chegaram agora. perdidas: chegaram enquanto o servidor estava desconectado. As duas contam como não lidas.
async function salvarMensagens(msgs, { novas = false, perdidas = false, usarMemoria = true } = {}) {
  const rows = [], pares = [], nomes = [], revogadas = [], editadas = [];
  for (const m of msgs) {
    const chat = m.key?.remoteJid && jidNormalizedUser(m.key.remoteJid);
    if (ignorarChat(chat) || !m.key.id) continue;
    const pm = normalizeMessageContent(m.message)?.protocolMessage;
    // mensagem apagada (REVOKE = 0) ou editada (MESSAGE_EDIT = 14): apontam para a original
    if (pm?.key?.id && pm.type === 0) { revogadas.push({ chat, id: pm.key.id }); continue; }
    if (pm?.key?.id && pm.type === 14 && pm.editedMessage) {
      const info = infoMensagem({ message: pm.editedMessage });
      if (info) editadas.push({ chat, id: pm.key.id, texto: info.texto });
      continue;
    }
    const info = infoMensagem(m);
    if (!info) continue;
    const r = linhaDe(m, info, chat);
    rows.push(r);
    // aproveita os pares LID <-> telefone que vêm nas chaves
    if (m.key.remoteJidAlt) pares.push(isLidUser(m.key.remoteJid) ? { lid: m.key.remoteJid, pn: m.key.remoteJidAlt } : { lid: m.key.remoteJidAlt, pn: m.key.remoteJid });
    if (m.key.participant && m.key.participantAlt) pares.push(isLidUser(m.key.participant) ? { lid: m.key.participant, pn: m.key.participantAlt } : { lid: m.key.participantAlt, pn: m.key.participant });
    if (!m.key.fromMe && m.pushName && r.sender_jid && !isJidGroup(r.sender_jid)) nomes.push({ id: r.sender_jid, notify: m.pushName });
  }
  if (pares.length) await salvarLidMaps(pares);
  if (nomes.length) await salvarContatos(nomes);

  // guarda no banco só as conversas em cache; o resto vai para a memória
  const chatsDoLote = [...new Set([...rows.map((r) => r.chat_jid), ...revogadas.map((x) => x.chat), ...editadas.map((x) => x.chat)])];
  const conhecidos = chatsDoLote.length
    ? (await q('select jid, cached, last_ts, last_key from zap.chats where jid = any($1)', [chatsDoLote])).rows : [];
  const emCache = new Set(conhecidos.filter((x) => x.cached).map((x) => x.jid));
  const tsAntes = new Map(conhecidos.map((x) => [x.jid, Number(x.last_ts || 0)]));
  // não lidas: cada mensagem recebida conta uma vez, mesmo que o WhatsApp entregue de novo
  const naoLidas = new Map();
  if (novas || perdidas) {
    const chaveDe = (r) => r.chat_jid + '\u0000' + r.id;
    const recebidas = rows.filter((r) => !r.from_me && r.type !== 'gp2' && (novas || r.ts >= (tsAntes.get(r.chat_jid) || 0)));
    const vistas = new Set(conhecidos.map((x) => chaveDe({ chat_jid: x.jid, id: x.last_key })));
    const noBanco = recebidas.filter((r) => emCache.has(r.chat_jid));
    if (noBanco.length) {
      const ja = await q('select chat_jid, id from zap.messages where chat_jid = any($1) and id = any($2)', [[...emCache], noBanco.map((r) => r.id)]);
      ja.rows.forEach((x) => vistas.add(chaveDe(x)));
    }
    for (const r of recebidas) {
      const k = chaveDe(r);
      if (vistas.has(k) || memoria.get(r.chat_jid)?.has(r.id)) continue;
      vistas.add(k);
      naoLidas.set(r.chat_jid, (naoLidas.get(r.chat_jid) || 0) + 1);
    }
  }
  await upsertMensagens(rows.filter((r) => emCache.has(r.chat_jid)));
  if (usarMemoria) rows.filter((r) => !emCache.has(r.chat_jid)).forEach(guardarNaMemoria);

  // última mensagem de cada conversa: mantém prévia e "âncora" sempre atualizadas
  // (a mesma mensagem entregue de novo não desfaz uma apagada ou editada)
  const nova = `coalesce(chats.last_ts, 0) <= $3
    and not (chats.last_key is not distinct from $7 and (chats.last_type is not distinct from 'revoked' or coalesce(chats.last_raw, '') ${MARCADA}))`;
  const ultimas = new Map();
  for (const r of rows) if (!ultimas.has(r.chat_jid) || ultimas.get(r.chat_jid).ts <= r.ts) ultimas.set(r.chat_jid, r);
  for (const r of ultimas.values()) {
    await q(
      `insert into zap.chats (jid, is_group, last_ts, last_preview, last_type, last_from_me, last_key, last_raw, unread)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (jid) do update set
         unread = chats.unread + $9,
         last_preview = case when ${nova} then $4 else chats.last_preview end,
         last_type    = case when ${nova} then $5 else chats.last_type end,
         last_from_me = case when ${nova} then $6 else chats.last_from_me end,
         last_key     = case when ${nova} then $7 else chats.last_key end,
         last_raw     = case when ${nova} then $8 else chats.last_raw end,
         last_ts = greatest(chats.last_ts, $3), updated_at = now()`,
      [r.chat_jid, isJidGroup(r.chat_jid), r.ts, previa(r.type, r.body), r.type, r.from_me, r.id, r.raw, naoLidas.get(r.chat_jid) || 0],
    );
    if (isJidGroup(r.chat_jid)) garantirNomeGrupo(r.chat_jid);
    const antes = tsAntes.get(r.chat_jid) || 0;
    // chegou atrasada (mais velha que a última conhecida): entra no meio da conversa, então quem está lendo relê a página.
    // Histórico antigo pedido ao celular (usarMemoria = false) não é novidade.
    const atrasada = usarMemoria && rows.some((x) => x.chat_jid === r.chat_jid && x.ts < antes);
    if (atrasada) marcar(r.chat_jid, 'mensagem', 'edicao');
    else if (r.ts >= antes) marcar(r.chat_jid, 'mensagem');
  }

  // apagadas / editadas: atualiza banco, memória e a prévia (se for a última mensagem)
  for (const { chat, id } of revogadas) {
    const marca = marcaDaCorrecao({ apagada: true });
    await q("update zap.messages set type = 'revoked', body = '', raw = left(raw, -1) || $3 where chat_jid = $1 and id = $2", [chat, id, marca]);
    const mem = memoria.get(chat)?.get(id);
    if (mem) Object.assign(mem, { type: 'revoked', body: '', raw: comMarca(mem.raw, marca), corrigida: true });
    await q("update zap.chats set last_preview = '[mensagem apagada]', last_type = 'revoked', last_raw = left(last_raw, -1) || $3 where jid = $1 and last_key = $2", [chat, id, marca]);
    marcar(chat, 'edicao');
  }
  for (const { chat, id, texto } of editadas) {
    const marca = marcaDaCorrecao({ texto });
    await q("update zap.messages set body = $3, raw = left(raw, -1) || $4 where chat_jid = $1 and id = $2 and type <> 'revoked'", [chat, id, texto, marca]);
    const mem = memoria.get(chat)?.get(id);
    if (mem && mem.type !== 'revoked') Object.assign(mem, { body: texto, raw: comMarca(mem.raw, marca), corrigida: true });
    await q(`update zap.chats set last_raw = left(last_raw, -1) || $4, last_preview = case when last_type = 'chat' then left($3, 80) else last_preview end
      where jid = $1 and last_key = $2 and last_type is distinct from 'revoked'`, [chat, id, texto, marca]);
    marcar(chat, 'edicao');
  }
  return rows.length;
}

// Alguém abriu a conversa: passa a guardar as mensagens dela e grava o que já está na memória
const ativadas = new Set(); // já ativadas neste processo: não repete as gravações a cada leitura
async function ativarCache(jids) {
  jids = jids.filter((j) => !ativadas.has(j) || memoria.has(j));
  if (!jids.length) return 0;
  const r = await q('update zap.chats set cached = true where jid = any($1) and not cached returning jid', [jids]);
  const paraGravar = [];
  for (const jid of jids) {
    const mem = memoria.get(jid);
    if (mem) { paraGravar.push(...mem.values()); totalMemoria -= mem.size; memoria.delete(jid); }
  }
  // a última mensagem (guardada no índice) também entra, para a conversa não começar vazia
  // (sem trocar a que já está salva, que pode ter sido apagada ou editada depois)
  const ultimas = [];
  const ult = await q('select jid, last_raw, last_type from zap.chats where jid = any($1) and last_raw is not null', [jids]);
  for (const row of ult.rows) {
    const m = JSON.parse(row.last_raw, BufferJSON.reviver);
    const info = infoMensagem(m);
    if (row.last_type === 'revoked') m._corrigida = { apagada: true };
    if (info) ultimas.push(linhaDe(m, info, row.jid));
  }
  await upsertMensagens(paraGravar);
  await upsertMensagens(ultimas, { trocar: false });
  jids.forEach((j) => ativadas.add(j));
  return r.rowCount;
}

// Pede ao celular mensagens mais antigas de uma conversa e espera elas chegarem (até `ms`).
// `jids`: todos os ids da conversa (telefone e LID). O celular pode responder por qualquer um deles,
// então a espera fica registrada em todos, e a âncora é a mensagem mais antiga entre eles.
async function buscarNoCelular(jids, ms = 10_000) {
  jids = [].concat(jids);
  if (!wa.sock || wa.state !== 'conectado') return 'desconectado';
  const r = await q('select raw, ts from zap.messages where chat_jid = any($1) order by ts asc limit 1', [jids]);
  if (!r.rows[0]) return 'sem_ancora';
  const ancora = JSON.parse(r.rows[0].raw, BufferJSON.reviver);
  let timer, resolver;
  const chegou = new Promise((resolve) => {
    resolver = resolve;
    for (const j of jids) {
      const lista = esperandoHistorico.get(j) || [];
      lista.push(resolve);
      esperandoHistorico.set(j, lista);
    }
    timer = setTimeout(() => resolve(false), ms);
  });
  const limpar = () => {
    clearTimeout(timer);
    for (const j of jids) {
      const lista = (esperandoHistorico.get(j) || []).filter((fn) => fn !== resolver);
      if (lista.length) esperandoHistorico.set(j, lista); else esperandoHistorico.delete(j);
    }
  };
  try {
    await wa.sock.fetchMessageHistory(50, ancora.key, Number(r.rows[0].ts));
  } catch (e) {
    limpar();
    console.error(`[${login}]`, 'pedido de histórico falhou:', e.message);
    return 'erro';
  }
  const ok = await chegou;
  limpar();
  return ok ? 'recebido' : 'sem_resposta';
}

// mensagens têm chave composta (conversa + id)
async function upsertMensagens(rows, { trocar = true } = {}) {
  rows = dedupe(rows, ['chat_jid', 'id']);
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 200) {
    const bloco = rows.slice(i, i + 200);
    const cols = ['chat_jid', 'id', 'from_me', 'sender_jid', 'push_name', 'ts', 'type', 'body', 'raw'];
    const params = [];
    const values = bloco.map((r) => '(' + cols.map((c) => { params.push(r[c] ?? null); return '$' + params.length; }).join(',') + ')');
    await q(
      `insert into zap.messages (${cols.join(',')}) values ${values.join(',')}
       on conflict (chat_jid, id) ${trocar ? `do update set type = excluded.type, body = excluded.body, raw = excluded.raw,
         push_name = coalesce(excluded.push_name, messages.push_name)
         where messages.type <> 'revoked' and coalesce(messages.raw, '') not ${MARCADA}` : 'do nothing'}`, params);
  }
}

// Grupos novos: busca o nome (assunto) uma vez
const gruposBuscados = new Set();
async function garantirNomeGrupo(jid) {
  if (gruposBuscados.has(jid) || !wa.sock) return;
  gruposBuscados.add(jid);
  const r = await q('select name from zap.chats where jid = $1', [jid]);
  if (r.rows[0]?.name) return;
  try {
    const meta = await wa.sock.groupMetadata(jid);
    if (meta?.subject) { await q('update zap.chats set name = $2 where jid = $1', [jid, meta.subject]); marcar(jid); }
  } catch {}
}

// Fila: os eventos chegam muito rápido (sincronização de histórico); gravamos em ordem
let fila = Promise.resolve();
const enfileirar = (nome, fn) => {
  fila = fila.then(fn).catch((e) => console.error(`[${login}]`, `erro ao gravar ${nome}:`, e.message));
  return fila;
};

// ---------- Conexão ----------
let conectadoEm = 0;
let vinculoNovo = false, timerSincronia; // leu o QR agora: o celular vai mandar o histórico inicial
function fimDaSincronia() { clearTimeout(timerSincronia); wa.sincronizando = false; }

// Presença "indisponível": o WhatsApp só manda notificação para o celular quando nenhum aparelho
// vinculado está "online". O Baileys já manda isso ao conectar; reforçamos depois de conectar e de enviar.
let timerOffline;
function ficarOffline() {
  clearTimeout(timerOffline);
  timerOffline = setTimeout(() => {
    if (wa.sock && wa.state === 'conectado') wa.sock.sendPresenceUpdate('unavailable').catch(() => {});
  }, 1_000);
}

// Ao conectar, o WhatsApp entrega a fila do que chegou enquanto estava fora e avisa quando acaba.
// Sem esse aviso, a conexão parece boa, mas as mensagens novas ficam presas atrás da fila.
let timerAtraso;
function esperandoFila() {
  atrasadoDesde ||= Date.now();
  clearTimeout(timerAtraso);
  timerAtraso = setTimeout(() => {
    if (!atrasadoDesde || wa.state !== 'conectado') return;
    wa.atrasado = true;
    console.warn(`[${login}]`, 'conectado, mas ainda recebendo mensagens atrasadas');
  }, Math.max(0, 30_000 - wa.atrasadaHa)); // o normal leva poucos segundos
  timerAtraso.unref();
}
function filaEmDia() {
  if (wa.atrasado) console.log(`[${login}]`, `mensagens em dia depois de ${Math.round(wa.atrasadaHa / 60_000)} min`);
  clearTimeout(timerAtraso);
  atrasadoDesde = 0;
  wa.atrasado = false;
}

let tentativas = 0;
let substituicoes = 0; // quantas vezes outra instância tomou a sessão em seguida

// Desliga a conexão sem reconectar (o Render manda SIGTERM na instância antiga durante o deploy)
async function encerrar() {
  desligada = true;
  clearTimeout(timerReconexao);
  try { wa.sock?.end(undefined); } catch {}
  wa.state = 'encerrado';
}

// Uma conexão por vez: duas na mesma sessão se derrubam. `viva` = conexão aberta e ainda não encerrada;
// `conectando` = abertura em andamento, compartilhada por quem chamar nesse meio-tempo.
let viva = null, conectando = null, timerReconexao;
const esperaDaVez = () => Math.min(30_000, 2_000 * 2 ** Math.min(tentativas++, 4));
function agendarConexao(ms) {
  clearTimeout(timerReconexao);
  if (encerrando || emEspera || desligada) return;
  timerReconexao = setTimeout(() => conectar().catch(() => {}), ms);
}
async function conectar() {
  if (encerrando || emEspera || desligada) return;
  if (MODO_TESTE && schema === 'zap') { wa.state = 'desligada (MODO_TESTE)'; return; }
  if (viva) return viva;
  if (conectando) return conectando;
  clearTimeout(timerReconexao);
  if (wa.state === 'parado') wa.state = 'iniciando';
  conectando = abrirConexao().catch((e) => {
    // ex.: banco fora do ar por um instante. Nunca desiste: tenta de novo, esperando cada vez mais
    const ms = esperaDaVez();
    console.error(`[${login}]`, `falha ao conectar: ${e.message}; tento de novo em ${ms / 1000} s`);
    if (!desligada && !wa.state.startsWith('desconectado')) wa.state = 'reconectando';
    agendarConexao(ms);
    throw e;
  }).finally(() => { conectando = null; });
  return conectando;
}
// Falha se demorar demais: uma consulta pendurada não pode travar as próximas tentativas
function comPrazo(ms, oque, promessa) {
  let t;
  return Promise.race([promessa, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(oque + ' demorou demais')), ms); })])
    .finally(() => clearTimeout(t));
}
async function abrirConexao() {
  if (!souDona) await comPrazo(30_000, 'o banco', marcarDona()); // subiu agora (ou assumiu): passa a ser a dona
  const { state, saveCreds } = await comPrazo(30_000, 'o banco', usePgAuthState(q));
  const { version } = await comPrazo(10_000, 'a versão', fetchLatestBaileysVersion()).catch(() => ({}));
  if (encerrando || emEspera || desligada) return; // desligou enquanto preparava

  const sock = makeWASocket({
    ...(version && { version }), // sem ela, vale a que vem no Baileys
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    browser: Browsers.windows('Zap Simples'),
    markOnlineOnConnect: false, // não aparecer "online" para os contatos
    syncFullHistory: false,     // histórico recente na conexão; o mais antigo é pedido sob demanda
    getMessage: async (key) => {
      // from_me: o Baileys usa isto para reenviar; uma mensagem recebida nunca pode sair como se fosse nossa
      const r = await q('select raw from zap.messages where chat_jid = $1 and id = $2 and from_me = $3', [jidNormalizedUser(key.remoteJid), key.id, !!key.fromMe]);
      return r.rows[0] ? JSON.parse(r.rows[0].raw, BufferJSON.reviver).message : undefined;
    },
  });
  wa.sock = viva = sock;
  let filaEntregue = false; // pode ser avisado antes ou depois do 'open'

  sock.ev.on('creds.update', () => saveCreds().catch((e) => console.error(`[${login}]`, 'erro ao salvar sessão:', e.message)));

  sock.ev.on('connection.update', async (u) => {
    if (wa.sock !== sock) return; // aviso de uma conexão antiga: não mexe na atual
    if (u.connection === 'close') viva = null;
    if (u.qr) {
      wa.state = 'aguardando_qr';
      wa.qr = await QRCode.toDataURL(u.qr);
    }
    if (u.isNewLogin) vinculoNovo = true;
    if (u.receivedPendingNotifications) { filaEntregue = true; filaEmDia(); }
    if (u.connection === 'open') {
      if (vinculoNovo) {
        vinculoNovo = false;
        wa.sincronizando = true;
        clearTimeout(timerSincronia);
        timerSincronia = setTimeout(fimDaSincronia, 2 * 60_000); // se o histórico não vier, não fica avisando para sempre
        timerSincronia.unref();
      } else lerArquivadasEm(5_000);
      tentativas = 0;
      // ficou de pé por 2 min sem ninguém tomar a sessão: zera a contagem de substituições
      setTimeout(() => { if (wa.sock === sock && wa.state === 'conectado') substituicoes = 0; }, 120_000);
      wa.state = 'conectado';
      if (!filaEntregue) esperandoFila();
      wa.qr = null;
      wa.me = jidNormalizedUser(sock.user?.id);
      conectadoEm = Date.now();
      console.log(`[${login}]`, 'WhatsApp conectado como', wa.me);
      setTimeout(() => ficarOffline(), 3_000);
    }
    if (u.connection === 'close') {
      fimDaSincronia();
      if (encerrando || desligada) { wa.state = 'encerrado'; return; } // servidor desligando (deploy) ou conta excluída
      if (!state.creds.me) { // QR expirou sem ninguém ler: para, e gera outro quando a pessoa abrir o painel
        wa.state = 'parado'; wa.qr = null; return;
      }
      const code = u.lastDisconnect?.error?.output?.statusCode;
      // o que o WhatsApp apontou como motivo (ex.: ack status/media = ficou sem confirmação). Sem ids nem conteúdo
      const alvo = u.lastDisconnect?.error?.data?.attrs;
      const motivo = [alvo?.class, alvo?.type].filter((x) => typeof x === 'string').join('/');
      const durou = conectadoEm ? Math.round((Date.now() - conectadoEm) / 60_000) : 0;
      conectadoEm = 0;
      console.warn(`[${login}]`, `conexão caiu (código ${code ?? '?'}: ${u.lastDisconnect?.error?.message || 'sem detalhe'}${motivo && ' ' + motivo}) depois de ${durou} min`);
      let espera = esperaDaVez();
      if (code === DisconnectReason.loggedOut) {
        console.warn(`[${login}]`, 'Aparelho desconectado no celular: apagando sessão e gerando novo QR');
        wa.state = 'desconectado: aparelho removido no celular';
        // se não der, a próxima conexão é recusada de novo e volta para cá
        filaEmDia(); // vínculo novo começa do zero
        await limparSessao(q).catch((e) => console.error(`[${login}]`, 'não deu para apagar a sessão:', e.message));
      } else if (code === DisconnectReason.connectionReplaced) {
        // outra instância abriu a mesma sessão. Se ela é a dona registrada (ex.: a versão nova de um deploy),
        // esta fica em espera e não reconecta.
        const d = await lerDona().catch(() => null);
        if (d && d.eu !== EU && Date.now() - d.batida < VENCE_MS) {
          souDona = false;
          emEspera = true;
          wa.state = 'em espera (outra instância assumiu a sessão)';
          console.warn(`[${login}]`, 'outra instância assumiu a sessão; esta fica em espera');
          return;
        }
        // não é outra instância nossa (ex.: rodando no PC): reconecta, mas espera bem mais a cada vez
        substituicoes++;
        espera = Math.min(10 * 60_000, 30_000 * 2 ** Math.min(substituicoes - 1, 5));
        console.warn(`[${login}]`, `sessão aberta em outro lugar; tento de novo em ${Math.round(espera / 1000)} s`);
        wa.state = 'reconectando';
      } else {
        wa.state = 'reconectando';
      }
      agendarConexao(espera);
    }
  });

  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, syncType, progress }) =>
    enfileirar('histórico', async () => {
      if (lidPnMappings?.length) await salvarLidMaps(lidPnMappings);
      if (contacts?.length) await salvarContatos(contacts);
      if (chats?.length) await salvarChats(chats, { syncType });
      // sincronização inicial: só atualiza a lista de conversas/prévias; sob demanda (6): guarda (a conversa foi aberta)
      const n = await salvarMensagens(messages || [], { usarMemoria: false });
      // 0 = histórico inicial (INITIAL_BOOTSTRAP), já gravado. As arquivadas vêm depois, com as conversas já no banco
      if (syncType === 0) { fimDaSincronia(); lerArquivadasEm(30_000); }
      avisarHistorico(new Set((messages || []).map((m) => m.key?.remoteJid && jidNormalizedUser(m.key.remoteJid))));
      // resposta sob demanda vazia = não há mensagens mais antigas: libera quem estava esperando
      if (syncType === 6 && !messages?.length) avisarHistorico([...esperandoHistorico.keys()]);
      console.log(`[${login}]`, `histórico (tipo ${syncType}${progress != null ? `, ${progress}%` : ''}): ${chats?.length || 0} conversas, ${contacts?.length || 0} contatos, ${n} mensagens`);
    }));
  sock.ev.on('lid-mapping.update', (m) => enfileirar('lid', () => salvarLidMaps([m])));
  sock.ev.on('contacts.upsert', (c) => enfileirar('contatos', () => salvarContatos(c)));
  sock.ev.on('contacts.update', (c) => enfileirar('contatos', () => salvarContatos(c)));
  sock.ev.on('chats.upsert', (c) => enfileirar('conversas', () => salvarChats(c)));
  sock.ev.on('chats.update', (ups) => { const antigas = relendo; return enfileirar('conversas', async () => {
    for (const u of ups) {
      if (antigas) delete u.unreadCount;
      if (!u.id || ignorarChat(u.id)) continue;
      const jid = jidNormalizedUser(u.id);
      if (u.unreadCount === 0) await q('update zap.chats set unread = 0 where jid = $1', [jid]); // lida no celular
      if (u.name) await q('update zap.chats set name = $2 where jid = $1', [jid, u.name]);
      if (u.unreadCount === 0 || u.name) marcar(jid);
      if (typeof u.archived === 'boolean') await salvarArquivada(jid, u.archived);
    }
  }); });
  sock.ev.on('groups.update', (gs) => enfileirar('grupos', async () => {
    for (const g of gs) if (g.id && g.subject) {
      await q('update zap.chats set name = $2 where jid = $1', [jidNormalizedUser(g.id), g.subject]);
      marcar(jidNormalizedUser(g.id));
    }
  }));
  sock.ev.on('messages.upsert', ({ messages, type }) =>
    enfileirar('mensagens', () => salvarMensagens(messages, { novas: type === 'notify', perdidas: type === 'append' })));

  return sock;
}

// ---------- Ações usadas pela API ----------
async function enviarConteudo(jid, content, quoted) {
  const msg = generateWAMessageFromContent(jid, content, { userJid: wa.me, quoted });
  await wa.sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
  ficarOffline();
  await enfileirar('envio', () => salvarMensagens([msg]));
  return msg;
}

async function telefoneDe(jid) {
  if (!jid) return null;
  if (jid.endsWith('@s.whatsapp.net')) return '+' + jid.split('@')[0];
  if (isLidUser(jid)) {
    const r = await q('select pn from zap.lid_map where lid = $1', [jid]);
    let pn = r.rows[0]?.pn;
    if (!pn && wa.sock?.signalRepository?.lidMapping) {
      pn = await wa.sock.signalRepository.lidMapping.getPNForLID(jid).catch(() => null);
      if (pn) await salvarLidMaps([{ lid: jid, pn }]);
    }
    return pn ? '+' + jidNormalizedUser(pn).split('@')[0] : null;
  }
  return null;
}

async function baixarMidia(raw) {
  const m = JSON.parse(raw, BufferJSON.reviver);
  const content = normalizeMessageContent(m.message);
  const ct = getContentType(content);
  let c = content[ct];
  if (ct === 'documentWithCaptionMessage') c = c.message?.documentMessage;
  let buffer;
  try {
    buffer = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: wa.sock.updateMediaMessage });
  } catch (e) {
    // Link do arquivo expirou: pede ao celular para reenviar a mídia e tenta de novo.
    // (o Baileys deveria fazer isso sozinho, mas confere o código de erro no campo errado)
    const status = e?.output?.statusCode ?? e?.status;
    if (![403, 404, 410].includes(status)) throw e;
    const atualizada = await Promise.race([
      wa.sock.updateMediaMessage(m),
      new Promise((_, rej) => setTimeout(() => rej(new Error('o celular não reenviou a mídia a tempo')), 20_000)),
    ]);
    buffer = await downloadMediaMessage(atualizada, 'buffer', {});
    // guarda o link novo para a próxima vez
    q('update zap.messages set raw = $3 where chat_jid = $1 and id = $2',
      [jidNormalizedUser(m.key.remoteJid), m.key.id, JSON.stringify(atualizada, semMiniatura)]).catch(() => {});
  }
  return { buffer, mimetype: c?.mimetype || 'application/octet-stream', filename: c?.fileName || null };
}

// Começa a conectar se ainda não começou (ex.: conta nova abrindo o painel para ler o QR)
function garantir() {
  if (wa.state === 'parado') conectar().catch(() => {});
}

return { id, login, schema, q, wa, conectar, garantir, encerrar, ativarCache, buscarNoCelular, enviarConteudo, telefoneDe, baixarMidia, ficarOffline, cursor, novidadesDesde, esperarNovidade, lerArquivadasEm };
}
