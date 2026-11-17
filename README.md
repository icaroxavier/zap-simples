# Zap Simples

Painel mínimo para ler e mandar mensagens do seu WhatsApp pessoal, com uma API para outra IA usar.
Usa `whatsapp-web.js` (não oficial: conecta como "dispositivo vinculado", igual ao WhatsApp Web).

> ⚠️ Não oficial = viola os Termos do WhatsApp. Uso pessoal e em volume baixo costuma ser ok, mas existe risco de ban.

## Rodar

1. `npm install`
2. Copie `.env.example` para `.env` e defina `APP_USER`, `APP_PASS` e `API_KEY`
3. `npm start` → abra http://localhost:3000
4. Faça login e escaneie o QR Code no celular: **WhatsApp → Dispositivos conectados → Conectar dispositivo**

A sessão fica salva em `~/.zap-simples/session` (não precisa escanear de novo).
Para desconectar: remova o dispositivo no celular, ou apague essa pasta.

## API (para a outra IA)

Mande o header `x-api-key: <API_KEY>` em todas as chamadas.

| Ação | Chamada |
|---|---|
| Status / QR | `GET /api/status` |
| Conversas recentes | `GET /api/chats?q=nome&limit=10&offset=0` |
| Buscar contatos | `GET /api/contacts?q=joao&limit=10&offset=0` |
| Ler mensagens | `GET /api/messages?id=5511999999999@c.us&limit=20&offset=0` (offset=20 traz as 20 anteriores) |
| Enviar | `POST /api/send` com `{"id":"...@c.us","texto":"oi"}` ou `{"numero":"5511999999999","texto":"oi"}` |

Listas são paginadas e respondem `{ itens, temMais, proximoOffset }` (contatos e conversas também trazem `total`). Limites: 50 por página nas buscas, 100 nas mensagens, até 500 mensagens por conversa.

Exemplo:

```bash
curl -H "x-api-key: SUA_CHAVE" "http://localhost:3000/api/contacts?q=maria"
curl -X POST -H "x-api-key: SUA_CHAVE" -H "Content-Type: application/json" -d '{"numero":"5511999999999","texto":"oi"}' http://localhost:3000/api/send
```

Todo envio fica registrado em `envios.log` (data, origem `web`/`api`, destino e texto).

## Notas técnicas (Windows)

- Usa o Chrome/Edge já instalado (ou `CHROME_PATH`).
- A sessão fica num caminho curto porque caminhos com mais de 260 caracteres quebram o banco do WhatsApp Web.
- Se o WhatsApp Web abrir a nova página `/login/` (que a lib ainda não suporta), o servidor limpa os dados e recarrega sozinho.
