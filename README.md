# Zap Simples

Painel mínimo para ler e mandar mensagens do seu WhatsApp pessoal, com uma API para outra IA usar.

- **WhatsApp**: [Baileys](https://github.com/WhiskeySockets/Baileys) (sem navegador; conecta como "dispositivo vinculado").
- **Banco**: Postgres (Supabase), schema `zap`.
- **Hospedagem**: Render (serviço Node sempre ligado).

> ⚠️ Não oficial = viola os Termos do WhatsApp. Uso pessoal e em volume baixo costuma ser ok, mas existe risco de ban.

## O que fica salvo

| Sempre | Só quando alguém abre a conversa |
|---|---|
| Sessão do WhatsApp (`zap.auth`) | Mensagens daquela conversa (`zap.messages`) |
| Contatos: nome e telefone (`zap.contacts`, `zap.lid_map`) | |
| Índice de conversas: nome, data, prévia e última mensagem (`zap.chats`) | |

- Conversas nunca abertas: as mensagens novas ficam só na memória (até 5.000), e a prévia no índice é atualizada a cada mensagem (inclusive apagadas e editadas).
- Ao abrir uma conversa, o servidor passa a guardar as mensagens dela. Se faltar histórico, pede ao celular as mais antigas e espera até 10 s.
- Envios ficam registrados em `zap.send_log`.

## Rodar localmente

1. `npm install`
2. Crie `.env` (veja `.env.example`): `APP_USER`, `APP_PASS`, `API_KEY`, `DATABASE_URL`
3. `npm run dev` → http://localhost:3000
4. Faça login e escaneie o QR: **WhatsApp → Dispositivos conectados → Conectar dispositivo**

A sessão fica no banco: o mesmo login serve local e na Render, **mas nunca rode os dois ao mesmo tempo** (o WhatsApp derruba uma das conexões).

## API (para a outra IA)

Mande o header `x-api-key: <API_KEY>` em todas as chamadas.

| Ação | Chamada |
|---|---|
| Status / QR | `GET /api/status` (inclui `somenteLeitura`) |
| Conversas (mais recentes primeiro) | `GET /api/chats?q=nome&limit=10&offset=0` |
| Buscar contatos (quem conversou por último primeiro) | `GET /api/contacts?q=joao&limit=10&offset=0` |
| Ler mensagens | `GET /api/messages?id=<id da conversa ou contato>&limit=20&offset=0` |
| Baixar mídia | `GET /api/media?chat=...&id=...` (a URL já vem pronta em `midia.url`) |
| Dados do contato ou grupo | `GET /api/contact?id=...` ou `?numero=5511...` (produtos: `&produtos=10&cursor=...`, experimental) |
| Conferir destinatário | `GET /api/recipient?id=...` ou `?numero=5511...` → nome e telefone real |
| Enviar | `POST /api/send` com `{"id":"...","texto":"oi"}` ou `{"numero":"5511999999999","texto":"oi"}` |

- Listas paginadas: `{ itens, total, temMais, proximoOffset }`. Limites: 50 por página nas buscas, 100 nas mensagens.
- Telefone real (`+55...`) em conversas, autores e destinatários, mesmo quando o WhatsApp usa `@lid`.
- Mensagens trazem `autor`, `tipo`/`tipoRotulo`, `suportado` e, conforme o tipo, `midia`, `localizacao`, `contatos` ou `enquete`; menus trazem `interativo`.
- `GET /api/messages` também devolve:
  - `atualizado`: `true` quando o WhatsApp está conectado. As mensagens novas chegam em tempo real, então as mais recentes mostradas estão em dia.
  - `historico`, que trata só de mensagens **mais antigas** que as salvas: `parcial` (há mais; use `proximoOffset`), `completo` (o celular confirmou o início da conversa) ou `nao_confirmado` (não deu para perguntar ao celular agora; pedir `proximoOffset` tenta de novo).
  - `aviso` (opcional): texto explicando um problema, por exemplo quando o celular não respondeu ou o WhatsApp está desconectado.
- Ler a mesma conversa de novo com `offset=0` em menos de 10 min não espera o celular outra vez. Só a próxima página força nova tentativa.
- `GET /api/contact` consulta o WhatsApp na hora e não guarda nada no banco. Campos:
  - `nome`, `telefone`, `lid`.
  - `nomes`: `salvoNaAgenda`, `perfil` (o nome que a pessoa usa no WhatsApp) e `empresaVerificada`.
  - `foto`: link direto do WhatsApp. Ele expira; peça de novo se der erro.
  - `recado`: `{texto, desde}`.
  - `empresa`, só em contas comerciais: `descricao`, `categoria`, `email`, `sites`, `endereco`, `horario`.
  - `produtos`: o catálogo, só quando você pede com `&produtos=N`. Traz `itens` (nome, preço, moeda, descrição, link, imagem) e `proximoCursor`. **É experimental**: nos testes o WhatsApp não respondeu ao pedido de catálogo de nenhuma empresa (o motivo vem em `avisos.produtos`).
  - `conversa`.
  - Grupos trazem `grupoInfo`: nome, descrição, criação, participantes e admins.
  - `avisos`: diz o que não deu para ver. Por exemplo, a foto ou o recado podem estar privados pelas configurações de privacidade do contato.
- Responder a um menu: `POST /api/interact` com `{"chat":"...","id":"<id da mensagem do menu>","escolha":{"tipo":"resposta","id":"..."}}`. `tipo` pode ser `resposta` (botão), `lista` (linha da lista) ou `formulario` (com `campos`).

## Segurança

- **Limite de login**: 5 erros por IP a cada 15 min (e 30 no total) bloqueiam por 15 min.
- **Modo só leitura**: `READ_ONLY=true` nas variáveis de ambiente.
- **2FA**: `node ativar-2fa.js` gera o segredo; coloque `TOTP_SECRET` nas variáveis de ambiente. A chave de API continua funcionando sem 2FA.

## Limitações conhecidas

- Mídia antiga (semanas/meses) pode não abrir: o link do WhatsApp expira e o pedido de reenvio ao celular às vezes falha.
- Enquetes: mostra pergunta e opções; votar não é suportado.
