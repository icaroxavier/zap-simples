# Contexto completo do Zap Simples

Tudo o que foi decidido, descoberto e configurado ao construir o projeto (17 a 30/11/2026), para quem continuar o trabalho, seja pessoa ou IA.
O uso da API está no [README](../README.md). O banco está em [schema.sql](schema.sql).

> **Segredos não ficam no repositório.** Senha do painel, chave da API, senha do banco e segredo 2FA ficam nas variáveis de ambiente da Render e no `.env` local, que está no `.gitignore`. Os nomes das variáveis estão em [.env.example](../.env.example).

## O que é

Painel web e API para o WhatsApp **pessoal**, para outra IA ler e mandar mensagens.
- Desde 03/12/2026 tem cadastro: várias pessoas, cada uma com login, chave de API e o próprio WhatsApp. Antes era login único.
- Conecta como "dispositivo vinculado" pelo [Baileys](https://github.com/WhiskeySockets/Baileys), sem navegador.
- Não é oficial e viola os Termos do WhatsApp; existe risco de ban. A ideia é uso pessoal e em volume baixo.

## Infraestrutura

| O quê | Onde |
|---|---|
| Código | GitHub `icaroxavier/zap-simples` (privado), branch `main` |
| Hospedagem | Render, plano **Free** desde 30/11/2026 (o Starter foi suspenso por cobrança). Dorme após 15 min sem visitas, então o servidor se visita a cada 10 min (`server.js`) e um GitHub Actions (`.github/workflows/despertador.yml`) o acorda a cada 30 min como reserva. O Free dá 750 h/mês, o bastante para 1 serviço 24 h. Serviço `srv-dbup4cpsrm7s73fiol4g`, workspace `tea-csp7i13gbbvc73etff8g` |
| URL | https://zap-simples.onrender.com |
| Deploy | Automático a cada push na `main`. Build `npm install`, start `npm start` |
| Banco | Supabase Postgres, projeto `spgugzlnqrbgpyxxnilc` (us-east-1), schema `zap`. Conexão pelo pooler em **modo sessão** (porta 5432) |
| Node | >= 22 (o local usa 26). Projeto em ESM (`"type": "module"`) |

Variáveis de ambiente: `APP_USER`, `APP_PASS`, `API_KEY`, `DATABASE_URL`, `PORT` e, opcionais, `READ_ONLY` e `TOTP_SECRET`.

## Arquivos

| Arquivo | Papel |
|---|---|
| `contas.js` | Cadastro, senhas (scrypt), chaves de API (sha256), criação e exclusão do schema de cada conta |
| `server.js` | Express: login, API, regras de histórico, dados do contato, desligamento no deploy (SIGTERM) |
| `wa.js` | Conexão Baileys, gravação no banco, cache por conversa, pedido de histórico ao celular, dona da sessão, presença |
| `pg-auth-state.js` | Sessão do Baileys guardada no Postgres (`zap.auth`) |
| `db.js` | Pool `pg` e helper `q()` |
| `interativo.js` | Lê menus (botões, listas, formulários/flows, carrossel) e monta as respostas |
| `totp.js`, `ativar-2fa.js` | 2FA (TOTP) opcional no login |
| `index.html` | Tela no estilo WhatsApp, enxuta para IA (sem build, JS puro) |
| `ferramentas/tela-mock.cjs` | Servidor falso com dados inventados, para testar a tela sem tocar no WhatsApp real |
| `docs/schema.sql` | Estrutura do banco |

## Histórico das decisões

1. **17/11**: primeira versão com whatsapp-web.js (Chrome headless). Era pesada e instável na hospedagem.
2. **18/11**: trocou para **Baileys 7.0.0-rc14** com sessão no Postgres, sem navegador. Restos da versão antiga: as pastas `.wwebjs_*` e o `envios.log` locais, que estão no `.gitignore`.
3. **18/11**: a libsignal (dentro do Baileys) imprimia sessões com **chaves privadas** via `console.log`. O `server.js` filtra essas linhas antes de chegarem aos logs da Render.
4. **18/11**: menus interativos aparecem e podem ser respondidos (`POST /api/interact`). Formulários (flows) são experimentais: os campos não vêm na mensagem, então usamos os de um envio anterior.
5. **Política de armazenamento**, pedida pelo dono:
   - Sempre salvos: a sessão, os contatos, o mapa LID↔telefone e o índice de conversas com a prévia atualizada.
   - Mensagens: só das conversas que alguém abriu (`chats.cached`). As outras ficam só na memória (até 5.000).
   - Dados do contato (`/api/contact`) nunca são salvos.
6. **24/11**: diagnóstico de erro intermitente em `/api/messages`. A resposta não deixava claro se o histórico estava completo. Foram criados os campos `atualizado`, `historico` (`parcial` | `completo` | `nao_confirmado`) e `aviso`.
7. **24/11**: no deploy, a instância nova e a antiga abriam a mesma sessão e se derrubavam (`connectionReplaced`), deixando o serviço 2 a 4 min fora.
   - Correção: uma "dona da sessão" no banco (`zap.auth` id `instancia-ativa`), com batida a cada 20 s e vencimento em 75 s.
   - A instância mais nova vence; a antiga fica "em espera" e não reconecta. O SIGTERM chama `encerrar()`.
   - Resultado: a troca leva cerca de 1 s.
8. **24/11**: dados do contato (foto, nomes, número, recado, perfil comercial, grupo).
   - O catálogo de produtos (`getCatalog`) **nunca respondeu**: deu timeout nas ~25 empresas testadas, tanto pelo LID quanto pelo número.
   - Por isso ficou opcional (`&produtos=N`) e marcado como experimental.
9. **28/11**: o dono reclamou que o celular vivia "sincronizando" e que as notificações pararam de chegar.
   - Causa encontrada: toda leitura de conversa com pouco histórico pedia mensagens antigas ao celular (`fetchMessageHistory`).
   - Agora só um pedido explícito de página antiga (`offset > 0`) consulta o celular. O limite é 1 pedido a cada 20 s no total e 1 a cada 2 min por conversa. O início confirmado de uma conversa fica salvo (`inicio:` em `zap.auth`).
   - O Baileys já mandava presença `unavailable` e recibos `inactive`, igual ao WhatsApp Web parado. Mesmo assim, passamos a reforçar o `unavailable` depois de conectar e depois de cada envio.
   - Os logs mostravam ~5 reconexões por dia, cada uma provocando uma sincronização no celular. Agora toda queda registra o código e o motivo (`conexão caiu (código X: ...) depois de N min`).
10. **28/11**: tela nova no estilo WhatsApp, com pouco texto para a IA ler (uma conversa ≈ 300 caracteres):
    - horas em HH:MM e autor só quando muda;
    - mídia como `[imagem]`;
    - status só aparece quando está desconectado;
    - atualização a cada 5 s, só do banco (trocada em 22/12, ver item 14).

11. **30/11**: a Render suspendeu o serviço por cobrança. Foi criado o "despertador" para o plano grátis: o servidor se visita a cada 10 min e há um GitHub Actions de reserva a cada 30 min. Falta o dono trocar o plano para Free e regularizar a conta na Render.
12. **03/12**: várias contas. Decisões:
    - **Um schema por conta** (`zap_u<id>`), em vez de uma coluna `user_id` em todas as tabelas. O código continua escrevendo SQL com `zap.`, e `consultaDaConta(schema)` (db.js) troca pelo schema da conta. Assim o isolamento não depende de lembrar um `where user_id` em cada consulta.
    - `wa.js` virou uma fábrica: `criarInstancia(conta)` tem estado próprio (socket, memória, filas). Só a "dona da sessão" é global e passou para `contas.controle`.
    - No `server.js`, cada requisição autenticada roda dentro da conta via `AsyncLocalStorage`; `q`, `wa` e companhia apontam para a conta da requisição.
    - O papel do banco `zap_app` ganhou `CREATE` no banco, para criar os schemas das contas novas (migração `contas_multiusuario`). Ele tem `bypassrls`, e a API pública do Supabase não vê nada.
    - A conta principal é semeada de `APP_USER`/`APP_PASS`/`API_KEY` e continua com o schema `zap`.
    - Limites: `MAX_CONTAS` (5 por padrão, por causa da memória), 3 cadastros por IP por hora, e um QR não lido para a conexão até a pessoa voltar.
13. **22/12**: a sessão do WhatsApp foi perdida (última atualização em 11/12) e ninguém percebeu, porque o `/healthz` responde `ok` mesmo sem WhatsApp. Foi criado o `/healthz/whatsapp`, e o despertador passou a falhar quando a conta principal está desconectada. A causa da queda não foi descoberta (os logs já tinham expirado).
14. **22/12**: menos requests, no modelo do WhatsApp Web (carregar uma vez, depois só diferenças). Antes a tela pedia status e mensagens a cada 5 s e a lista a cada 15 s.
    - Cada conta tem um contador de mudanças **na memória** (`marcar()` em wa.js) e `/api/novidades` responde a partir dele; "nada mudou" não toca no banco. O cursor é `<época>.<versão>`, e a época muda a cada reinício.
    - Escolhemos long polling em vez de WebSocket/SSE: a mesma chamada serve para a tela e para a outra IA. Toda gravação que muda uma conversa precisa chamar `marcar()` **depois** de gravar.
    - Mensagens atrasadas contam como `edicao`, porque entram no meio da conversa e o `depois=` não as traria.
    - A lista escolhe a página pelo índice antes de resolver nomes, e a conta do cookie fica 60 s em cache.
15. **22/12**: tela mais clara e arquivadas separadas.
    - Desconectado mostra uma faixa grande, apaga a lista e desliga o envio. Depois de ler o QR, `sincronizando` avisa enquanto o celular manda o histórico inicial (levou 20 s no teste real).
    - `chats.archived`: o WhatsApp guarda as arquivadas no registro `regular_low` e só manda diferenças. Por isso `lerArquivadasEm()` relê esse registro do começo uma vez por vínculo (marca `arquivadas-lidas` em `zap.auth`). A releitura **não** pode usar `isInitialSync = true`: o Baileys retém as marcações esperando o histórico inicial.
    - A lista vem sem as arquivadas (`?arquivadas=sim|todas` muda isso); a busca procura em todas e a novidade traz `arquivada`.

16. **26/12**: conexão caindo a cada 50 min desde 23/12 (`Stream Errored (ack)`), com as mensagens chegando até 33 h atrasadas e tudo parecendo conectado.
    - Bate com defeitos conhecidos do Baileys 7.0.0-rc14: não confirmava os status (stories) que chegam no formato novo (WhiskeySockets/Baileys#2858) e pedia só as primeiras 100 pendências depois de reconectar (#2954). Corrigidos nas versões seguintes; passamos para a 7.3.1, que também traz correções de segurança.
    - Em 26/12 às 01:33 o WhatsApp desvinculou o aparelho (401). Não se sabe se foi por causa disso.
    - Agora `atrasado` aparece na tela e em `/api/status` quando a fila passa de 30 s, e o `/healthz/whatsapp` falha se passar de 10 min. O log da queda diz o que ficou sem confirmação (ex.: `status/media`).
    - O Baileys novo quer guardar um segredo por mensagem (`message-secret`). `pg-auth-state.js` ignora de propósito, para não encher o banco: na falta, ele usa o `getMessage`.

## Como as coisas funcionam (detalhes que não estão no README)

- **Conexão**: `conectar()` pode ser chamado à vontade; só existe uma conexão por conta (`viva`/`conectando`). Toda falha agenda outra tentativa com espera crescente (até 30 s); nada fica parado esperando reinício.
- **Apagadas e editadas**: o `raw` salvo ganha a marca `_corrigida` (`{apagada}` ou `{texto}`). Com ela, uma nova entrega ou o `last_raw` nunca traz o original de volta.
- **Não lidas**: cada mensagem recebida conta uma vez, inclusive as que chegaram com o servidor fora (`append`). O histórico só troca a contagem se trouxer uma e não for mais velho que a conversa; o pedido de antigas (tipo 6) nunca mexe.
- **Mídia**: só imagem (sem SVG), áudio e vídeo abrem no navegador; o resto sai como download, porque um HTML recebido rodaria dentro do painel.
- **LID × telefone**: a mesma conversa pode existir como `@lid` e como `@s.whatsapp.net`. `jidsDaConversa()` junta as duas, e `telefoneDe()` resolve o telefone pelo `zap.lid_map` ou pelo Baileys.
- **Histórico sob demanda**: `buscarNoCelular(jids)` usa como âncora a mensagem salva mais antiga entre todos os ids da conversa e espera até 10 s pela resposta (`syncType 6`). Uma resposta vazia significa que não há mais mensagens.
- **Envio**: a tela sempre consulta `/api/recipient` e mostra o nome e o telefone reais antes de confirmar. Todo envio vai para `zap.send_log`.
- **Modo só leitura**: `READ_ONLY=true` bloqueia `/api/send` e `/api/interact`.
- **Login**: 5 erros por IP a cada 15 min, ou 30 no total, bloqueiam por 15 min. A sessão do navegador fica só na memória, então um deploy pede login de novo. A chave de API continua valendo.

## Regras de segurança combinadas com o dono

- Nunca rodar o servidor local apontando para o banco de produção enquanto a Render está no ar: o WhatsApp derruba uma das conexões. Para testar a tela, use `node ferramentas/tela-mock.cjs .`.
- Não commitar o `.env`, logs com conteúdo de mensagens (`envios.log`) nem pastas de sessão.
- Enviar mensagens em nome do dono, apagar dados em massa ou fazer compras só com confirmação explícita dele.

## Pendências e ideias

- **Notificações e "sincronizando"**: falta confirmar com o dono se melhorou depois de 28/11. Se não melhorou, olhar nos logs o código das quedas e atacar as reconexões.
- **~14,8 mil mensagens** foram salvas por engano antes da política de "só conversas abertas". Ainda não foi decidido se devem ser apagadas; é irreversível e precisa de confirmação.
- No celular, o dono deve remover o dispositivo antigo "Chrome", da época do whatsapp-web.js, em *Dispositivos conectados*.
- Testar respostas a menus interativos com uma empresa automatizada real (o dono vai testar).
- Catálogo de produtos: investigar se o Baileys ainda suporta `getCatalog`, ou testar com uma empresa que sabidamente tem catálogo.
- Mídia antiga pode não abrir: o link expira e o pedido de reenvio ao celular às vezes falha.
- Votar em enquetes não é suportado.
