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
  { id: '333@s.whatsapp.net', nome: 'Loja Exemplo', telefone: '+5585933330000', grupo: false, naoLidas: 0, ultimaMensagem: { data: iso(60 * 30), deMim: false, tipo: 'interativo', previa: 'Escolha uma opção' } },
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
app.get('/api/status', (q, r) => r.json({ state: 'conectado', qr: null, somenteLeitura: false }));
app.get('/api/chats', (q, r) => { const t = (q.query.q || '').toLowerCase(); const it = chats.filter((c) => c.nome.toLowerCase().includes(t)); r.json({ itens: it, total: it.length, temMais: false, proximoOffset: null }); });
app.get('/api/contacts', (q, r) => r.json({ itens: [{ id: '444@s.whatsapp.net', nome: 'Ana Lima', telefone: '+5585944440000' }], total: 1, temMais: false }));
app.get('/api/messages', (q, r) => {
  const all = msgs[q.query.id] || []; const off = Number(q.query.offset) || 0;
  const page = all.slice(Math.max(0, all.length - off - 20), all.length - off);
  r.json({ itens: page, temMais: q.query.id === '111@s.whatsapp.net' && off === 0, proximoOffset: off + page.length, atualizado: true, historico: off ? 'completo' : 'nao_confirmado' });
});
app.get('/api/recipient', (q, r) => { const c = chats.find((x) => x.id === q.query.id); r.json({ id: q.query.id || q.query.numero + '@s.whatsapp.net', nome: c?.nome, telefone: c?.telefone || '+' + q.query.numero, grupo: c?.grupo }); });
app.post('/api/send', (q, r) => { (msgs[q.body.id] ||= []).push({ id: 'n' + Date.now(), chat: q.body.id, deMim: true, autor: { nome: 'Eu' }, tipo: 'chat', suportado: true, texto: q.body.texto, data: new Date().toISOString() }); r.json({ ok: true, destino: {} }); });
app.post('/api/interact', (q, r) => r.json({ ok: true, resposta: 'ok' }));
app.get('/api/contact', (q, r) => r.json({ nome: 'Ana Souza', telefone: '+5585911110000', nomes: { salvoNaAgenda: 'Ana Souza', perfil: 'Ana' }, recado: { texto: 'Disponível' }, avisos: { foto: 'privada' } }));
const P = process.env.PORT || 3999; app.listen(P, () => console.log("mock em " + P));
