# Zap Simples

Painel mínimo para ler e mandar mensagens do WhatsApp pessoal, com uma API para outra IA usar. Várias pessoas podem usar: cada uma cria sua conta e conecta o próprio WhatsApp.

Contexto completo (decisões, infraestrutura, pendências): [docs/CONTEXTO.md](docs/CONTEXTO.md). Banco: [docs/schema.sql](docs/schema.sql).

- **WhatsApp**: [Baileys](https://github.com/WhiskeySockets/Baileys) (sem navegador; conecta como "dispositivo vinculado").
- **Banco**: Postgres (Supabase). Contas em `contas.usuarios`; os dados de cada conta ficam num schema só dela (`zap` para a conta principal, `zap_u<id>` para as outras).
- **Hospedagem**: Render (serviço Node sempre ligado).

> ⚠️ Não oficial = viola os Termos do WhatsApp. Uso pessoal e em volume baixo costuma ser ok, mas existe risco de ban.

## Contas

- **Criar conta**: na tela de login, "Criar conta" (usuário e senha de pelo menos 8 caracteres). Logo em seguida aparece a **chave da API**, uma única vez. Depois é só ler o QR no celular: WhatsApp → Dispositivos conectados.
- **Conta principal**: criada sozinha na primeira vez a partir de `APP_USER`, `APP_PASS` e `API_KEY`. Fica com os dados que já existiam (schema `zap`) e é a única com 2FA (`TOTP_SECRET`). Não pode ser excluída.
- **Botão "Conta"**: gerar nova chave de API (a antiga para de funcionar), sair, excluir a conta. Excluir apaga tudo da pessoa e desconecta o WhatsApp dela.
- **Isolamento**: cada conta tem um schema próprio no banco, e cada requisição só enxerga o schema de quem fez login ou de quem é a chave.
- **Variáveis**:
  - `MAX_CONTAS` (padrão 5): cada WhatsApp conectado usa memória do servidor; no plano grátis da Render (512 MB), mais de 5 é arriscado.
  - `CADASTRO=fechado`: desliga o cadastro.
  - `CODIGO_CONVITE=...`: só quem tiver o código consegue se cadastrar.
- Uma conta nova que não lê o QR fica parada e gera outro QR quando a pessoa volta ao painel.
- Teste local: `MODO_TESTE=1` não conecta o WhatsApp da conta principal nem disputa a sessão com a produção.

## O que fica salvo

| Sempre | Só quando alguém abre a conversa |
|---|---|
| Sessão do WhatsApp (`zap.auth`) | Mensagens daquela conversa (`zap.messages`) |
| Contatos: nome e telefone (`zap.contacts`, `zap.lid_map`) | |
| Índice de conversas: nome, data, prévia e última mensagem (`zap.chats`) | |

- Conversas nunca abertas: as mensagens novas ficam só na memória (até 5.000), e a prévia no índice é atualizada a cada mensagem (inclusive apagadas e editadas).
- Ao abrir uma conversa, o servidor passa a guardar as mensagens dela.

## Celular (sincronização e notificações)

- Pedir histórico ao celular faz ele mostrar "sincronizando". Por isso o servidor só pede quando alguém busca uma página mais antiga (`offset > 0`). O limite é 1 pedido a cada 20 s no total e 1 a cada 2 min por conversa. Quando o celular confirma o início de uma conversa, isso fica salvo e ele não é consultado de novo.
- O servidor fica sempre "indisponível" (como o WhatsApp Web parado), para o celular continuar recebendo notificações. Isso é reforçado ao conectar e depois de cada envio.
- Ler a API e usar a tela não falam com o celular: tudo vem do banco.

## Tela

Tem o visual do WhatsApp (lista à esquerda, conversa à direita; no celular, uma tela por vez), mas com pouco texto, para uma IA ler gastando poucos tokens:
- Horas no formato HH:MM, separadores de dia, e o autor só aparece em grupos quando muda.
- Mídia aparece como `[imagem]`, `[áudio 12s]` etc. e só baixa ao clicar.
- O status só aparece quando o WhatsApp **não** está conectado.
- Para começar uma conversa nova, digite o número na pesquisa.
- Todo envio ou resposta a menu mostra o destinatário real e pede confirmação.
- A tela funciona como o WhatsApp Web: carrega a lista uma vez e depois só recebe o que mudou, quase na hora e sem consultar o celular. As 10 últimas conversas abertas ficam prontas na memória da página.
- Envios ficam registrados em `zap.send_log`.

## Rodar localmente

1. `npm install`
2. Crie `.env` (veja `.env.example`): `APP_USER`, `APP_PASS`, `API_KEY`, `DATABASE_URL`
3. `npm run dev` → http://localhost:3000
4. Faça login e escaneie o QR: **WhatsApp → Dispositivos conectados → Conectar dispositivo**

A sessão fica no banco: o mesmo login serve local e na Render, **mas nunca rode os dois ao mesmo tempo** (o WhatsApp derruba uma das conexões).

## API (para a outra IA)

Mande o header `x-api-key: <sua chave>` em todas as chamadas. Cada conta tem a sua chave, e ela só dá acesso ao WhatsApp daquela conta.

| Ação | Chamada |
|---|---|
| Status / QR | `GET /api/status` (inclui `somenteLeitura` e `login`) |
| Minha conta | `GET /api/conta`, `POST /api/conta/nova-chave`, `POST /api/conta/excluir` com `{"pass":"..."}` |
| Conversas (mais recentes primeiro) | `GET /api/chats?q=nome&limit=10&offset=0` |
| Só as arquivadas | `GET /api/chats?arquivadas=sim` (a lista normal vem sem elas; `todas` junta) |
| **Teve novidade?** | `GET /api/novidades?desde=<cursor>&espera=25` |
| Só as mensagens novas | `GET /api/messages?id=...&depois=<id da última que você tem>` |
| Buscar contatos (quem conversou por último primeiro) | `GET /api/contacts?q=joao&limit=10&offset=0` |
| Ler mensagens | `GET /api/messages?id=<id da conversa ou contato>&limit=20&offset=0` |
| Baixar mídia | `GET /api/media?chat=...&id=...` (a URL já vem pronta em `midia.url`; documentos saem como `application/octet-stream`, e o tipo real está em `midia.mimetype`) |
| Dados do contato ou grupo | `GET /api/contact?id=...` ou `?numero=5511...` (produtos: `&produtos=10&cursor=...`, experimental) |
| Conferir destinatário | `GET /api/recipient?id=...` ou `?numero=5511...` → nome e telefone real |
| Enviar | `POST /api/send` com `{"id":"...","texto":"oi"}` ou `{"numero":"5511999999999","texto":"oi"}` |

### Como acompanhar com o mínimo de chamadas

1. `GET /api/chats?limit=20` uma vez. Guarde o `cursor`.
2. `GET /api/novidades?desde=<cursor>&espera=25`. A resposta fica segurada até algo mudar (ou até 25 s). Sem `espera`, responde na hora. Sempre guarde o `cursor` que veio.
   - Nada novo: `{"mudou":false,"atualizado":true,"cursor":"..."}` (não consulta o banco).
   - Algo novo: `conversas` traz só as que mudaram, já com prévia, horário e não lidas. `mudancas` diz o que houve: `mensagem` (chegou ou foi enviada), `edicao` (editada, apagada ou chegou atrasada), `arquivo` (arquivou ou desarquivou) ou vazio (só nome ou não lidas).
   - `recarregar: true`: o servidor reiniciou ou mudou coisa demais (mais de 50 conversas). Volte ao passo 1.
3. Precisa do texto? `GET /api/messages?id=...&depois=<id>` traz só as posteriores, da mais antiga para a mais nova; com `temMais`, repita com o id da última. Pode repetir mensagens do mesmo segundo: ignore pelo `id`. Se veio `edicao`, leia de novo sem `depois`.

`sincronizando: true` aparece logo depois de ler o QR, enquanto o celular manda as conversas: a lista ainda está incompleta.

`atualizado: false` significa WhatsApp desconectado ou ainda entregando mensagens atrasadas: "nada novo" não quer dizer que ninguém escreveu. `GET /api/status` diz qual dos dois (`state` e `atrasado`).

- Listas paginadas: `{ itens, total, temMais, proximoOffset }`. Limites: 50 por página nas buscas, 100 nas mensagens.
- Telefone real (`+55...`) em conversas, autores e destinatários, mesmo quando o WhatsApp usa `@lid`.
- Mensagens trazem `autor`, `tipo`/`tipoRotulo`, `suportado` e, conforme o tipo, `midia`, `localizacao`, `contatos` ou `enquete`; menus trazem `interativo`.
- `GET /api/messages` também devolve:
  - `atualizado`: `true` quando o WhatsApp está conectado. As mensagens novas chegam em tempo real, então as mais recentes mostradas estão em dia.
  - `historico`, que trata só de mensagens **mais antigas** que as salvas: `parcial` (há mais; use `proximoOffset`), `completo` (o celular confirmou o início da conversa) ou `nao_confirmado` (não deu para perguntar ao celular agora; pedir `proximoOffset` tenta de novo).
  - `aviso` (opcional): texto explicando um problema, por exemplo quando o celular não respondeu ou o WhatsApp está desconectado.
- A primeira página (`offset=0`) nunca consulta o celular. Se as mensagens salvas acabarem, vem `historico: "nao_confirmado"` com `proximoOffset`, e pedir essa página faz a consulta.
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
- **Aviso de queda**: `GET /healthz/whatsapp` (público) responde 200 com o WhatsApp da conta principal conectado e 503 sem ele. O despertador do GitHub consulta esse endereço e falha se a conta estiver fora.
- **2FA**: `node ativar-2fa.js` gera o segredo; coloque `TOTP_SECRET` nas variáveis de ambiente. A chave de API continua funcionando sem 2FA.

## Limitações conhecidas

- Mídia antiga (semanas/meses) pode não abrir: o link do WhatsApp expira e o pedido de reenvio ao celular às vezes falha.
- Enquetes: mostra pergunta e opções; votar não é suportado.
