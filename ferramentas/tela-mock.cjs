// Servidor falso só para ver a tela (dados inventados)
const path = require('path');
const ROOT = path.resolve(process.argv[2] || ".");
const express = require(path.join(ROOT, 'node_modules', 'express'));
const app = express();
app.use(express.json());
const agora = Date.now();
const iso = (minAtras) => new Date(agora - minAtras * 60000).toISOString();
const chats = [
  { id: '111@s.whatsapp.net', nome: 'Ana Souza', telefone: '+5585911110000', grupo: false, naoLidas: 2, ultimaMensagem: { data: iso(3), deMim: false, tipo: 'chat', previa: 'Combinado, até amanhã!' } },
  { id: '222@g.us', nome: 'Família', telefone: null, grupo: true, naoLidas: 0, ultimaMensagem: { data: iso(90), deMim: true, tipo: 'chat', previa: 'Chego às 19h' } },
  { id: '333@s.whatsapp.net', nome: 'Loja Exemplo', telefone: '+5585933330000', grupo: false, arquivada: true, naoLidas: 0, ultimaMensagem: { data: iso(60 * 30), deMim: false, tipo: 'interativo', previa: 'Escolha uma opção' } },
];
let msgs = {
  '111@s.whatsapp.net': [
    { id: 'a1', chat: '111@s.whatsapp.net', deMim: false, autor: { nome: 'Ana Souza' }, tipo: 'chat', suportado: true, texto: 'Oi! Tudo bem?', data: iso(60 * 26) },
    { id: 'a2', chat: '111@s.whatsapp.net', deMim: true, autor: { nome: 'Eu' }, tipo: 'chat', suportado: true, texto: 'Tudo ótimo, e você?', data: iso(60 * 25) },
    { id: 'a3', chat: '111@s.whatsapp.net', deMim: false, autor: { nome: 'Ana Souza' }, tipo: 'image', tipoRotulo: 'imagem', suportado: true, texto: 'olha isso', midia: { disponivel: true, url: '/x', mimetype: 'image/jpeg' }, data: iso(5) },
    { id: 'a4', chat: '111@s.whatsapp.net', deMim: false, autor: { nome: 'Ana Souza' }, tipo: 'chat', suportado: true, texto: 'Combinado, até amanhã!', data: iso(3) },
  ],
  '222@g.us': [
    { id: 'g1', chat: '222@g.us', deMim: false, autor: { nome: 'Pai', telefone: '+55859' }, tipo: 'chat', suportado: true, texto: 'Que horas vocês chegam?', data: iso(100) },
    { id: 'g2', chat: '222@g.us', deMim: false, autor: { nome: 'Pai', telefone: '+55859' }, tipo: 'ptt', tipoRotulo: 'áudio de voz', suportado: true, texto: '', midia: { disponivel: true, url: '/x', duracaoSeg: 12 }, data: iso(99) },
    { id: 'g3', chat: '222@g.us', deMim: false, autor: { nome: 'Mãe' }, tipo: 'chat', suportado: true, texto: 'Traz pão', data: iso(95) },
    { id: 'g4', chat: '222@g.us', deMim: true, autor: { nome: 'Eu' }, tipo: 'chat', suportado: true, texto: 'Chego às 19h', data: iso(90) },
  ],
  '333@s.whatsapp.net': [
    { id: 'l1', chat: '333@s.whatsapp.net', deMim: false, autor: { nome: 'Loja Exemplo' }, tipo: 'interativo', tipoRotulo: 'menu interativo', suportado: true, texto: '', data: iso(60 * 30),
      interativo: { cabecalho: 'Atendimento', texto: 'Escolha uma opção', rodape: 'Loja Exemplo', opcoes: [{ tipo: 'resposta', id: '1', texto: 'Pedidos' }, { tipo: 'resposta', id: '2', texto: 'Falar com atendente' }, { tipo: 'link', url: 'https://example.com', texto: 'Site' }] } },
  ],
};
let auth = false;
app.get('/', (q, r) => r.sendFile(path.join(ROOT, 'index.html')));
app.get('/auth-info', (q, r) => r.json({ doisFatores: false }));
app.post('/login', (q, r) => { auth = true; r.json({ ok: true }); });
app.post('/logout', (q, r) => { auth = false; r.json({ ok: true }); });
app.use('/api', (q, r, n) => auth ? n() : r.status(401).json({ erro: 'não autenticado' }));
let sincronizando = false, atrasado = false, atraso = 0; // /simular?sincronizando=1 e /simular?atraso=2000 (ms em cada resposta)
app.use('/api', (q, r, n) => (q.path === '/novidades' ? n() : setTimeout(n, atraso)));
let estado = 'conectado'; // troque com /simular?estado=aguardando_qr (ou reconectando, conectado...)
const QR = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="260" height="260"><rect width="260" height="260" fill="#fff"/><text x="60" y="135" font-size="22">QR de teste</text></svg>');
app.get('/api/status', (q, r) => r.json({ state: estado, qr: estado === 'aguardando_qr' ? QR : null, somenteLeitura: false, ...(sincronizando && { sincronizando }), ...(atrasado && { atrasado }) }));
app.get('/api/chats', (q, r) => { const t = (q.query.q || '').toLowerCase(); const it = chats.filter((c) => c.nome.toLowerCase().includes(t) && (t || !!c.arquivada === (q.query.arquivadas === 'sim'))).map((c) => ({ ...c, arquivada: !!c.arquivada })); r.json({ itens: it, total: it.length, temMais: false, proximoOffset: null, ...(!t && { arquivadas: chats.filter((c) => c.arquivada).length }), atualizado: estado === 'conectado' && !atrasado, cursor: 'mock.' + versao }); });
// novidades: como no servidor real, segura a resposta até algo mudar
let versao = 0; const mudou = new Map(); const esperando = new Set();
function marcar(id, tipo) { mudou.set(id, { v: ++versao, tipo }); for (const f of [...esperando]) f(); }
app.get('/api/novidades', async (q, r) => {
  const n = Number(String(q.query.desde).split('.')[1]);
  if (n === versao) await new Promise((ok) => { const f = () => { clearTimeout(t); esperando.delete(f); ok(); }; const t = setTimeout(f, (Number(q.query.espera) || 0) * 1000); esperando.add(f); });
  const conversas = chats.filter((c) => mudou.get(c.id)?.v > n).map((c) => ({ ...c, arquivada: !!c.arquivada, mudancas: [mudou.get(c.id).tipo] }));
  r.json({ mudou: !!conversas.length, ...(sincronizando && { sincronizando }), atualizado: estado === 'conectado' && !atrasado, cursor: 'mock.' + versao, ...(conversas.length && { conversas }) });
});
function nova(id, texto, deMim) {
  const data = new Date().toISOString(), c = chats.find((x) => x.id === id);
  (msgs[id] ||= []).push({ id: 'n' + Date.now() + versao, chat: id, deMim, autor: { nome: deMim ? 'Eu' : c?.nome }, tipo: 'chat', suportado: true, texto, data });
  if (c) { c.ultimaMensagem = { data, deMim, tipo: 'chat', previa: texto }; if (!deMim) c.naoLidas++; }
  chats.sort((a, b) => (a.ultimaMensagem.data < b.ultimaMensagem.data ? 1 : -1));
  marcar(id, 'mensagem');
}
// simula o celular: /simular?id=...&texto=... (recebe) ou &editar=<id da mensagem>
app.get('/simular', (q, r) => {
  const { id, texto, editar } = q.query;
  if (q.query.atraso) { atraso = Number(q.query.atraso); return r.json({ ok: true }); }
  if (q.query.sincronizando) { sincronizando = q.query.sincronizando === '1'; versao++; for (const f of [...esperando]) f(); return r.json({ ok: true }); }
  if (q.query.atrasado) { atrasado = q.query.atrasado === '1'; versao++; for (const f of [...esperando]) f(); return r.json({ ok: true }); }
  if (q.query.arquivar) { chats.find((c) => c.id === id).arquivada = q.query.arquivar === '1'; marcar(id, 'arquivo'); return r.json({ ok: true }); }
  if (q.query.estado) { estado = q.query.estado; versao++; for (const f of [...esperando]) f(); } else if (editar) { msgs[id].find((x) => x.id === editar).texto = texto; marcar(id, 'edicao'); } else nova(id, texto, false);
  r.json({ ok: true });
});
app.get('/api/contacts', (q, r) => r.json({ itens: [{ id: '444@s.whatsapp.net', nome: 'Ana Lima', telefone: '+5585944440000' }], total: 1, temMais: false }));
app.get('/api/messages', (q, r) => {
  const all = msgs[q.query.id] || [];
  if (q.query.depois) return r.json({ itens: all.slice(all.findIndex((x) => x.id === q.query.depois) + 1), temMais: false, atualizado: estado === 'conectado' && !atrasado });
  const off = Number(q.query.offset) || 0;
  const page = all.slice(Math.max(0, all.length - off - 20), all.length - off);
  r.json({ itens: page, temMais: q.query.id === '111@s.whatsapp.net' && off === 0, proximoOffset: off + page.length, atualizado: estado === 'conectado' && !atrasado, historico: off ? 'completo' : 'nao_confirmado' });
});
app.get('/api/recipient', (q, r) => { const c = chats.find((x) => x.id === q.query.id); r.json({ id: q.query.id || q.query.numero + '@s.whatsapp.net', nome: c?.nome, telefone: c?.telefone || '+' + q.query.numero, grupo: c?.grupo }); });
app.post('/api/send', (q, r) => { nova(q.body.id, q.body.texto, true); r.json({ ok: true, destino: {} }); });
app.post('/api/interact', (q, r) => r.json({ ok: true, resposta: 'ok' }));
app.get('/api/contact', (q, r) => r.json({ nome: 'Ana Souza', telefone: '+5585911110000', nomes: { salvoNaAgenda: 'Ana Souza', perfil: 'Ana' }, recado: { texto: 'Disponível' }, avisos: { foto: 'privada' } }));
const P = process.env.PORT || 3999; app.listen(P, () => console.log("mock em " + P));
